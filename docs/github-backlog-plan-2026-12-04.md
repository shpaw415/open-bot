# GitHub backlog triage and implementation plan

Snapshot: 2026-12-04. Repository: `shpaw415/open-bot`. Reviewed all **67 open issues**, including their comments, against local `main` at `18e33d0`. No open pull requests were returned at review time.

## Executive recommendation

Implementation update (working tree, 2026-12-04): the first wave implements R01 browser metadata redaction, the listener/deadline/transient-observation portion of R03, and R02 local-first pending skill reads, bounded save acknowledgement, serialized revision-safe sync and running-desktop retries. Durable thread-start operation receipts, unified council lifecycle/close evidence, screen provisioning, and direct-MCP atomic replacement remain subsequent work. See `AGENTS.md` → First-wave backlog reliability for the new contracts. Deployed runtime verification is still required before closing the canonical issues.

Continuation (2026-12-05): the first-wave control plane and desktop payload were deployed and hash-verified; 82 installed privacy/browser tests passed. The updater skipped the busy desktop's full container recycle, so compatible CLI/nav payloads were hot-applied and passive recorders restarted without interrupting turns. The following implementation batch adds shared council/thread/wake status proof and daemon resolution, idempotent guarded council close, explicit screen provisioning receipts and recovery, held/capacity protection, and transport-binding checks. Its affected regression run passes 530 tests across 30 files, with control typecheck/Biome/shell checks passing. The live browser benchmark could not allocate a throwaway screen: all eight physical display slots were occupied, and none was taken from active work. Durable thread-start operation receipts, later browser/native-input batches, and upstream direct-MCP atomic replacement remain separate work. See the new AGENTS reliability section for the interfaces and rollout order.

Rollout complete (2026-12-05): the council/screen batch was also deployed control-first, followed by hash-verified live desktop payloads. The final installed browser/privacy check passes 83 tests, and the live authoritative screen ensure and browser CLI smoke checks succeed. Full container recycling remains deferred while the desktop is busy. Exact artifact identities, verification scope, and remaining work are in [the rollout record](backlog-reliability-rollout-2026-12-05.md).

Browser navigation/dialog wave complete (2026-12-05): PR [#257](https://github.com/shpaw415/open-bot/pull/257) is merged at `6d1e449`, its tested payload is deployed, and #174/#191/#197/#205/#206 are verified closed. See [the implemented contract](browser-navigation-receipts.md). The next proposed implementation is **C2 / R10-R11: #175/#176/#210**, detailed in [the action-verification plan](pr-plan-browser-action-verification.md). That plan also records newer council/status/native-input/screen recurrences separately; they are outside this original 67-issue snapshot and are not implied fixed by prior merges.

Treat this as **29 triage groups**, not 67 separate implementations. Groups combine duplicate reports and related acceptance cases; they do not assert a shared root cause without evidence.

Start with credential redaction, transport/acknowledgement reliability, locally available skill reads, and screen ownership/provisioning. These failures create misleading observations and repeated recovery attempts across otherwise unrelated jobs.

| Area | Reports | Triage groups |
| --- | ---: | ---: |
| Credential redaction | 2 | 1 |
| Skills, council lifecycle, screen reliability | 21 | 4 |
| Browser and native-input correctness | 18 | 9 |
| Backup, installation, review, preview delivery | 4 | 4 |
| Memory integration / upstream coordination | 10 | 2 |
| Explicit enhancements and capability work | 11 | 8 |
| Deployment verification | 1 | 1 |
| **Total** | **67** | **29** |

Priorities below are proposed, not existing GitHub labels:

- **P0:** reported credential disclosure; first implementation slot.
- **P1:** broken workflows, ambiguous mutations, or unavailable required capabilities.
- **P2:** bounded diagnostics, ergonomics, and explicit enhancements after reliability.
- **External:** upstream work with an open-bot mitigation/verification task.
- **Ops:** validate deployed capability before changing implementation.

## Complete filtered inventory

The first issue in each row is the suggested tracking issue for that group. Keep distinct acceptance cases when consolidating reports.

| ID | Priority / disposition | Tracking issue and related reports | Implementation boundary |
| --- | --- | --- | --- |
| R01 | P0 | [#223](https://github.com/shpaw415/open-bot/issues/223), [#178](https://github.com/shpaw415/open-bot/issues/178) | Redact application auth headers, navigation/read URL credentials, and OTP input values. |
| R02 | P1 | [#170](https://github.com/shpaw415/open-bot/issues/170), [#166](https://github.com/shpaw415/open-bot/issues/166), [#179](https://github.com/shpaw415/open-bot/issues/179), [#195](https://github.com/shpaw415/open-bot/issues/195), [#219](https://github.com/shpaw415/open-bot/issues/219), [#221](https://github.com/shpaw415/open-bot/issues/221), [#222](https://github.com/shpaw415/open-bot/issues/222) | Immediate durable skill acknowledgement/readback; serialized, revision-safe sync. Direct MCP replacement atomicity also needs upstream coordination. |
| R03 | P1 | [#185](https://github.com/shpaw415/open-bot/issues/185), [#186](https://github.com/shpaw415/open-bot/issues/186), [#212](https://github.com/shpaw415/open-bot/issues/212), [#213](https://github.com/shpaw415/open-bot/issues/213), [#214](https://github.com/shpaw415/open-bot/issues/214), [#218](https://github.com/shpaw415/open-bot/issues/218) | Bounded status reads/waits and recoverable, idempotent thread-start receipts. |
| R04 | P1 | [#160](https://github.com/shpaw415/open-bot/issues/160), [#193](https://github.com/shpaw415/open-bot/issues/193), [#217](https://github.com/shpaw415/open-bot/issues/217) | Shared wait/status/close evidence and idempotent partial council cleanup. |
| R05 | P1 | [#183](https://github.com/shpaw415/open-bot/issues/183), [#188](https://github.com/shpaw415/open-bot/issues/188), [#190](https://github.com/shpaw415/open-bot/issues/190), [#216](https://github.com/shpaw415/open-bot/issues/216), [#220](https://github.com/shpaw415/open-bot/issues/220) | Authoritative screen allocation, capacity/failure receipts, consistent CDP/VNC ownership. |
| R06 | P1, reproduce on current image | [#172](https://github.com/shpaw415/open-bot/issues/172), [#204](https://github.com/shpaw415/open-bot/issues/204), [#199](https://github.com/shpaw415/open-bot/issues/199) | Native key routing: Shift+Tab and literal/keysym bracket handling. |
| R07 | P1 | [#198](https://github.com/shpaw415/open-bot/issues/198), [#202](https://github.com/shpaw415/open-bot/issues/202), [#203](https://github.com/shpaw415/open-bot/issues/203), [#207](https://github.com/shpaw415/open-bot/issues/207) | Clipboard ownership and native paste delivery; distinguish dispatch from verified insertion. |
| R08 | P2, feature | [#184](https://github.com/shpaw415/open-bot/issues/184), [#228](https://github.com/shpaw415/open-bot/issues/228), [#229](https://github.com/shpaw415/open-bot/issues/229) | Confidential stdin paste with content-free receipts and no downstream secret argv. |
| R09 | P1 | [#197](https://github.com/shpaw415/open-bot/issues/197), [#174](https://github.com/shpaw415/open-bot/issues/174), [#191](https://github.com/shpaw415/open-bot/issues/191) | Navigation readiness, actual-vs-requested URL receipts, context teardown handling. |
| R10 | P1 | [#175](https://github.com/shpaw415/open-bot/issues/175), [#210](https://github.com/shpaw415/open-bot/issues/210) | Action verification: ARIA/control/image/theme changes; inconclusive is not failed dispatch. |
| R11 | P1, small fix | [#176](https://github.com/shpaw415/open-bot/issues/176) | Preserve explicitly empty text arguments. |
| R12 | P1 | [#205](https://github.com/shpaw415/open-bot/issues/205), [#206](https://github.com/shpaw415/open-bot/issues/206) | Native beforeunload/dialog state in reload/eval receipts; preserve unsaved drafts. |
| R13 | P2, investigate | [#209](https://github.com/shpaw415/open-bot/issues/209) | Capture-time viewport/clip metrics and independent axis mapping under mobile emulation. |
| R14 | P2 | [#211](https://github.com/shpaw415/open-bot/issues/211) | Console truncation metadata and bounded full/suffix retrieval. |
| R15 | P1 | [#215](https://github.com/shpaw415/open-bot/issues/215) | Stable tab selection and close receipts; verify numbered list/action ordering. |
| R16 | P1, compatibility investigation | [#194](https://github.com/shpaw415/open-bot/issues/194) | Backup JSON generation on the deployed jq version; test default and labelled requests. |
| R17 | P1 | [#187](https://github.com/shpaw415/open-bot/issues/187) | Recoverable local install operation, stage progress/deadlines, correct skill-free messaging. |
| R18 | P1 | [#192](https://github.com/shpaw415/open-bot/issues/192) | Actionable marketplace review failures and safe retry without relaxing approval. |
| R19 | P1, investigate | [#182](https://github.com/shpaw415/open-bot/issues/182) | End-to-end preview relay health, distinct from local-server health. |
| R20 | External, high impact | [#20](https://github.com/shpaw415/open-bot/issues/20), [#165](https://github.com/shpaw415/open-bot/issues/165), [#167](https://github.com/shpaw415/open-bot/issues/167), [#171](https://github.com/shpaw415/open-bot/issues/171), [#180](https://github.com/shpaw415/open-bot/issues/180), [#181](https://github.com/shpaw415/open-bot/issues/181), [#189](https://github.com/shpaw415/open-bot/issues/189), [#208](https://github.com/shpaw415/open-bot/issues/208), [#224](https://github.com/shpaw415/open-bot/issues/224) | Track upstream exact-identifier retrieval and response budgets; separate ranking, tool payload, and automatic recall acceptance cases. |
| R21 | External + P2 guidance | [#196](https://github.com/shpaw415/open-bot/issues/196) | Actor/phase provenance and supersession of completed worker ownership claims in memory. |
| R22 | P2, feature | [#200](https://github.com/shpaw415/open-bot/issues/200), [#201](https://github.com/shpaw415/open-bot/issues/201) | Bounded tool-activity tail with startup-injection elision. |
| R23 | P2, enhancement | [#164](https://github.com/shpaw415/open-bot/issues/164) | Explicit timeout units; preserve the existing minutes-based spelling. |
| R24 | P2, feature | [#168](https://github.com/shpaw415/open-bot/issues/168) | Inspect/update effective step policy on an existing member; explicit same-member resume. |
| R25 | P2, feature | [#169](https://github.com/shpaw415/open-bot/issues/169) | Structured provider-policy vs Watchdog stop provenance and required next action. |
| R26 | P2, capability investigation | [#173](https://github.com/shpaw415/open-bot/issues/173) | Prove supported OS containment and resource/env guarantees before target execution. |
| R27 | P2, feature / scope decision | [#177](https://github.com/shpaw415/open-bot/issues/177) | Official GET-only Cloudflare Pages build diagnostics using existing auth internally. |
| R28 | Ops | [#157](https://github.com/shpaw415/open-bot/issues/157) | Verify image rollout and empty-stdin `type-secret` preflight; prior comment identifies an old installed image. |
| R29 | P2, feature | [#227](https://github.com/shpaw415/open-bot/issues/227) | Wake on a stalled holder without waiting for the whole council; preserve current ownership and stop reasons. |

## What the code actually establishes

### Shared transport failure is a strong lead, not a proven live root cause

`apps/control/src/server.ts:1117` starts `Bun.serve` without a global idle-timeout override. Selected handlers explicitly call `server.timeout(req, 0)` through `holdOpen`; the agent skills, council, and thread branches at `server.ts:1654–1678` do not use that callback. Their upstream calls can take substantially longer than a short connection idle budget. The plugin install code already documents this class of problem in `plugins.ts`.

`scripts/ob-thread.sh:215–239` only applies a curl deadline when a caller sets `REQ_MAX_TIME`; start/status do not uniformly do that. `wait` polls client-side, so making the entire wait one long server request is unnecessary. Its loop at lines 687–698 can turn the JSON transport-error envelope into an immediate `fail_on_error`, bypassing the intended transient-read tolerance.

Implementation must test the real HTTP listener, not just call handlers in memory. Correlate request duration, listener disconnects, desktop restarts, and handler failures before attributing every curl 52 to one cause.

### Durable skill storage exists but the read path still blocks

- `skills-routes.ts:139` awaits `makeClient()` before looking up a pending local row.
- Lines 144–146 await `flushPendingSkill()` before returning that row.
- PUT parks a local row but still waits for remote save and disk mirroring before acknowledgement.
- Lines 283–286 clear the pending row when `save` returns without an exception, even if `confirmed` is false. The later response explicitly admits that upstream GET may still 404.
- `viking-skills.ts:551–566` uses DELETE + POST for same-name replacement. Local HTTP fallback cannot make direct OpenViking MCP reads atomic during that gap.

R02 therefore needs immediate local reads/receipts, revision-aware background synchronization and upstream replacement coordination. Keeping a pending row until confirmed must be paired with serialization and compare-before-clear; otherwise an older sync can erase a newer pending edit or repeatedly re-apply a landed update.

### Earlier council fixes exist; the remaining paths are not unified

`councils.ts:327–337` already uses completed-message proof when live status fails, so reimplementing that fix is redundant. However, council status still performs multiple bounded upstream reads, and `closeCouncil` at lines 459–462 rejects from `desktopPhase` alone. `threads.ts` already has a more nuanced daemon-resolution path that checks actual desktop death information. Share verified state resolution rather than adding another independent heuristic.

`delegations.ts:261` falls back to an empty status map on a failed status read; the council all-idle test at lines 413–415 treats absent entries as not busy. Align wake decisions with the same explicit unknown/verified evidence contract. This code risk was found during the review; it is not a separately filed issue.

### Screen startup promises can outlive an allocation failure

`threadPromptSystem` in `threads.ts:853–863` races screen creation for four seconds and catches failures as null, then says the screen is still starting. `screens.ts:294–299` can instead have failed definitively on capacity. Both browser wrappers reject immediately when neither per-session VNC nor CDP files exist, and `screen-heal.sh:40–47` requires an existing portfile. Repeating a browser command cannot allocate a screen that never acquired that file.

The control plane must own allocation/reallocation. A wrapper must not guess a free display or use another session's stale CDP binding.

### Several browser defects have direct source evidence

- `nav/devtools.ts:368–379` caps header counts/value lengths but does not redact them. Network records retain those headers.
- URL stripping in `nav/chrome.ts:253–258` currently protects tab listings; navigation and page snapshots have other output paths.
- `nav/page.ts:436` rejects an explicitly empty `type` argument.
- `nav/cdp.ts:733–740` compares a limited click signature. It omits `aria-pressed`, other controls' values, image sources, and root theme state; it can also miss equal-length text changes.
- `nav/chrome.ts:135–150` checks for a non-about URL rather than DOM readiness, then can fall back to the requested URL if reading the actual state fails. `openFreshTab` similarly returns the requested URL without proving that it loaded.
- `nav/chrome.ts:269–278` assigns tab numbers from a fresh target list on every call. `closeTab` also obtains a new list, so list/action order drift is a plausible #215 explanation. Verify it rather than assuming the index is simply ignored.
- `nav/devtools.ts:400,430,446` truncates console/error text to 400 characters before it is stored; adding a full-read flag only at CLI output cannot recover the suffix.

### Native input requires live version-matched evidence

`ob-vnc.sh` already routes pure key sequences through xdotool (#162). The newer Shift+Tab reports could indicate stale images, a fallback branch, or a current native event problem; a source-only test cannot settle that.

The paste implementation at `ob-vnc.sh:226–235` kills every xclip process, starts clipboard ownership, sends Ctrl+V through the VNC input helper, sleeps 150 ms, then kills every xclip process again. This is both a cross-session interference risk and a timing/routing suspect. None of those steps proves insertion into the intended field.

`xshot.ts` and `coord.ts` already support independent horizontal/vertical factors. R13 should check the timing and meaning of the measured metrics, not invent anisotropic mapping as though it were missing.

### Two reports need special handling

- **#194:** the exact JSON expression from `ob-backup.sh:91` succeeds on this review host with **jq 1.7**. Reproduce using the installed desktop jq before claiming a reserved-word incompatibility. Audit analogous `$label` uses in group/skill CLIs if the target version proves affected.
- **#157:** its existing comment explicitly identifies an image predating the merged feature. Current source has `type-secret`; close only after a target-desktop preflight verifies rollout.

## Ordered implementation batches

Each letter is a delivery batch. Split the proposed PRs by ownership/module; avoid one giant reliability PR.

### A. Establish deployment facts and stop credential output

**A0 — R28 deployment verification (Ops).** Record control commit/build ID, image identity and relevant installed CLI hashes/versions, opencode version, jq version, and native input backend availability. Run the non-secret empty-stdin preflight for `type-secret`. Carry this version evidence into R06/R16 rather than closing recurrent reports from the merge date alone.

**A1 — R01 redaction (first code PR).**

- Create shared output sanitizers for browser URL receipts, recorder URLs, and headers. Keep internal target URLs intact for navigation/matching.
- Default network summaries to method/path/status/size/timing. Redact before event-log persistence as well as at output; arbitrary application header names require a safe default header policy, not only a short denylist.
- Extend credential-field detection to text OTP/verification inputs with a conservative classification and fixed filled/empty masking.
- Apply the same contract to success and error receipts. Explicit diagnostic expansion must not reveal auth-header values.
- Acceptance: synthetic auth query/fragment/userinfo, standard and custom session headers, and verification-code inputs never expose the synthetic secret in JSON, stdout/stderr, or recorder files. Useful status/path data survives.
- Extend `nav/devtools.test.ts`, `nav/chrome.test.ts`, `nav/cdp.test.ts`, `nav/page.test.ts`.

### B. Repair acknowledgement and state reliability

**B1 — R03/R04 transport and council lifecycle (staged PRs).**

1. Make slow authenticated routes use an explicit connection-lifetime policy with independent handler deadlines. Return structured deadline errors; do not merely remove all time limits.
2. Give CLI GET/status calls bounded per-attempt deadlines and transient-only read retries within the overall wait deadline. Transport unknown must remain distinct from busy/idle/stalled.
3. Unify daemon resolution and current-turn state evidence for wait, council status, close, and wakes. A completed old turn cannot prove a newly posted turn idle.
4. Add a caller request ID for start and a durable lookup receipt. Define recovery for the failure window between upstream session creation and saving the receipt; a control-plane operation row alone does not make that external side effect exactly-once. Existing post/notify dedupe is not start dedupe.
5. Make partial close retryable, treating an already-absent member as deleted, while preserving failed members and naming the actual phase/transport error.

Acceptance: exercise delayed responses past the listener's ordinary idle interval, a dropped start response after creation, transient status failures, newest-turn changes, partial delete followed by retry, and control restart. Exactly one member is created for one reconciled operation; no failed observation becomes an instruction to spawn a second writer.

Tests: `scripts/ob-thread.test.ts`, control `threads.test.ts`, `councils.test.ts`, `delegations.test.ts`, plus an actual `createServer` HTTP regression fixture for connection lifetime. Deploy the listener correction early; durable-operation schema work can follow separately.

**B2 — R02 durable skill read/write separation.** Depends on B1's HTTP coverage, but local-first handler work can be developed independently.

1. Validate and durably accept the authored revision, then promptly return `accepted/pending` with a stable revision/operation reference.
2. Serve the newest pending body before acquiring an upstream client or attempting any sync. List pending skills even when the upstream list is unavailable, with explicit partial coverage.
3. Serialize sync per user/skill; coalesce pending changes and clear only the exact successfully synchronized revision. Make retry/rename/delete crash-safe.
4. Preserve locally readable accepted content through remote indexing and confirmation. A read must not re-run a destructive replacement just to check progress.
5. Address direct-MCP atomic replacement with the upstream skills API owner. Until verified, distinguish the HTTP local-copy guarantee from direct `viking://` visibility.

Acceptance: slow/429/down upstream; immediate read after accepted save; indexing lag; replacement overlap; two concurrent edits; delete/rename during sync; restart after durable acceptance. A stale completion cannot erase a newer body. Extend `skills-routes.test.ts`, `viking-skills.test.ts`, `scripts/ob-skill.test.ts` and DB coverage if revision fields change.

**B3 — R05 authoritative screen allocation.**

- Persist/report `allocating`, `ready`, `capacity`, and `failed` with an actionable error instead of swallowing allocation failures into "still starting".
- Provide a supported authenticated ensure/reconcile path for a valid current session with no portfile, backed by the existing per-user allocator lock.
- Validate session/display/browser identity across control DB, portfiles, Chromium profile, Xvfb, and VNC. Detect stale ownership before touching a live renderer.
- Preserve user holds and active sessions. Queue/refuse capacity honestly; never steal another worker's screen.
- Acceptance: cold allocation, exhausted slots, startup failure, stale portfile, dead browser, held screen, concurrent ensure, and CDP-live/VNC-mismatched session. Verify both transports on the same harmless fixture.
- Tests: `screens.test.ts`, `scripts/screen-heal.test.ts`, wrapper fixtures; run `bun run bench:browser` before and after browser-stack changes.

### C. Restore truthful browser and native-input behavior

**C1 — R09/R12 navigation and dialogs.** Depend on a reliably assigned screen (B3).

- Track lifecycle/readiness and native dialog events. Report observed current URL, requested destination separately, loading state, and concrete navigation failure.
- Make early-document probes null-safe. Fresh-tab recovery is not success until observed state confirms it.
- Distinguish a beforeunload confirmation from a dead renderer; do not close its tab or auto-accept it. Retry only known inspection operations across context teardown; arbitrary eval is potentially mutating and must not be replayed.
- Acceptance fixtures: delayed SSR, redirect, navigation context change, failed load, fresh-tab recovery, and unsaved-draft reload with a pending native dialog. One issued mutation, preserved draft, accurate receipt.

**C2 — R10/R11 action verification.** Small empty-argument fix can ship before broader verification changes.

- Parse argument presence separately from text truthiness for clearing a field.
- Expand bounded observation signatures for target ARIA state, relevant controls, root theme, images and content changes. Do not include credential values in signatures emitted to the caller.
- Return dispatched/observed-change/inconclusive distinctly. No-change guidance must not recommend blindly repeating a possibly successful click.
- Acceptance: empty textarea replacement, ARIA pressed toggle, another input's changed value, equal-length content replacement, map tile zoom, root-class theme toggle, and intentionally unobservable handler. Verify each click executes once.

**C3 — R15 tab identity.**

- Preserve the mapping shown by a numbered listing or reject stale numbering; stable IDs remain the unambiguous path. Resolve close once and include closed/surviving target IDs in the receipt.
- Acceptance: open/activate/reorder tabs between listing and closing; close an inactive indexed tab, the active tab, and the final tab. A stale number cannot silently select a different target.

**C4 — R06/R07 native keyboard and paste (separate focused PRs).**

- Reproduce Shift+Tab and bracket input on the version-matched current image. Record selected backend and trusted keyboard event modifiers, without typed content.
- Replace global xclip kills with session/process-specific ownership and bounded transfer completion. Check X11/VNC clipboard handoff and native chord routing before choosing the correction.
- A generic native command can prove event dispatch without proving application insertion. Report that distinction; where a scoped readable target supports it, add content-free verification. Never infer success from exit 0 alone.
- Acceptance: real Shift+Tab backward focus, bracket key, Unicode paste, focused text area input/paste events, two simultaneous screens, held screen, clipboard ownership loss, and page-written clipboard followed by native paste. Use synthetic values only.
- Extend `images/opencode/ob-vnc.test.ts` and run native browser fixtures; string-matching shell tests alone are insufficient.

**C5 — R13/R14 capture and console diagnostics.**

- Capture viewport/layout/client dimensions, visual viewport, DPR, clip origin/size, timestamp and PNG dimensions around the actual screenshot; verify both transform axes after scroll/zoom/mobile emulation.
- Retain bounded diagnostic text with event IDs, original/retained lengths and truncation flags. Provide bounded suffix/full retrieval from retained text. Redact before retention/expansion.
- Acceptance: tall and short 320px pages, scrollbar changes and zoom; a long data-URL error whose useful suffix exceeds 400 characters.

### D. Delivery and operational tooling

**D1 — R16 backup compatibility.** Reproduce on target jq, then use a portable variable name if needed and audit sibling CLI builders. Fake-curl CLI tests should cover default/labelled/quoted labels and ensure invalid JSON never starts a backup. A live throwaway backup plus manifest/readability check is required before closing; an expression-only pass is not a backup receipt.

**D2 — R17 local install operations.** Reuse B1's request/operation receipt conventions. Record the current stage (validate, bundle, copy, setup, sync, finalize), elapsed time and bounded failure; offer status/reconciliation rather than blind reinstall. Do not print skill-indexing warnings for a skill-free plugin. Acceptance: minimal page plugin, slow copy/build, dropped reply after completion and failed stage followed by safe recovery. Installed tools/files must remain checksum-verified.

**D3 — R18 marketplace review diagnostics.** Can proceed independently of desktop batches.

- `apps/marketplace/src/lib/security.ts:540–560` currently logs limited parser details but collapses AI exceptions into an invalid verdict. Persist a redacted diagnostic code, pass (`security`/`privacy`), model/attempt identifier, finish reason and output-shape/length information in the review result.
- Differentiate provider/network failure, token exhaustion, unexpected response envelope, invalid JSON/schema, and artifact acquisition/storage failures. Do not expose raw prompts, secrets, or full model output in the public endpoint.
- Add bounded retry for appropriate transient service errors, with a reviewed-artifact digest preserved. A publish receipt must distinguish submitted/pending/error/approved; invalid review output never becomes approval.
- Extend `security.test.ts` and review-worker tests. Verify using a disposable submitted artifact and actionable diagnostics, then re-run the affected immutable plugin version through the actual gate.
- Roll out the shared review code to the review Worker and any Pages execution path; schema migrations only if persisted diagnostic fields require them.

**D4 — R19 preview relay.** Add local-vs-proxy-stage diagnostics and token/build identity checks, plus supported renewal of a proven expired relay. Test through the actual frame URL with the same routes/assets, not just a loopback GET. Do not remint/reload on an arbitrary upstream 5xx; preserve the existing dead-token-only recovery principle.

### E. Deliberate enhancements after the reliability base

| Group | Prerequisite | Smallest useful increment and acceptance |
| --- | --- | --- |
| R08 confidential paste | C4 | Explicit bounded `paste --stdin`; keep compatibility for ordinary TEXT. No content in downstream argv, logs or errors, including fallback utilities. Session ownership/hold checks precede delivery; clear secret buffers/clipboard ownership appropriately. No claim of `type-secret`'s origin binding for a generic native paste. |
| R22 activity tail | B1 | Optional `read --activity` or equivalent bounded endpoint: time, tool, state, concise outcome/path metadata; elide startup injections and secret-bearing args/output. Busy tool-only workers produce useful bounded output. |
| R23 timeout units | B1 | Add explicit seconds/minutes spelling and echo normalized deadline/unit. Keep `--timeout` as minutes for compatibility. Verify timeout under transient failures as well as busy responses. |
| R24 existing-member step policy | B1, R25 | Inspect effective cap and its source; explicit supported agent/policy change on the same member for the next turn. Do not promise arbitrary per-session caps before verifying daemon support. A continuation never replays an owned job automatically. |
| R25 stop provenance | B1 | Return `provider_policy`, `watchdog`, `step_limit`, or `unknown`, with redacted source/finding reference and next action. Preserve blocks and do not auto-switch provider or resume. |
| R26 OS containment | A0 | Verify existing `ob-sandbox check` on the actual desktop first. Its current fresh net namespace has no enabled loopback, and source bind-readonly does not prove every original source path is readonly. Design/prove the requested loopback, env allowlist, filesystem and resource guarantees before documenting them as supported. Extend to a supported container path only if required; run `bun run bench:sandbox` when sandbox-thread code changes. |
| R27 Pages diagnostics | Independent scope decision | Determine whether this belongs in a Cloudflare integration/plugin rather than the core desktop. Use documented read-only build APIs via existing auth without printing/extracting credentials. Prove access to historical build logs; Functions live logs are a different surface. |
| R29 early stalled-member wake | B1, R25 | Reconcile per-member terminal/stalled events with an actionable parent notification even while other members run. Deduplicate/defer while the parent is busy; add bounded recovery for missed events. Preserve the current holder and do not create a replacement writer or auto-resume a blocked turn. |

### F. External memory work

**R20:** [volcengine/OpenViking#7413](https://github.com/volcengine/OpenViking/issues/7413) was verified open during this review. #20 already consolidates the upstream family. Record three distinct acceptance requirements there: exact-identifier relevance/no-match semantics, per-hit/total payload bounds even when a backend abstract is huge, and budget/deduplication for automatic recall. The repository loads `@openviking/opencode-plugin`; its seed autoRecall configuration is not the implementation of the MCP `find` response. Trace installed plugin/server versions and ownership before proposing a wrapper or upstream patch. Do not hide truncation or mutate stored memories to satisfy an output budget.

**R21:** worker-local file leases should not be durable global project authority. Tighten authoring guidance to keep ephemeral ownership in current coordination state and mark durable completion/supersession. Coordinate extraction/provenance changes with the memory service owner. Acceptance: a completed worker's old claim is historical, and retrieval cannot present it as a current exclusive assignment. This is separate from ranking/payload size.

## Consolidation and closure policy

- **Exact duplicate pairs:** #203 → #202 and #201 → #200 share the same source report ID and essentially identical text. Preserve one canonical issue and both routing receipts.
- **Same requested feature:** #228/#229 can consolidate into #184, preserving stdin/private-input acceptance details.
- **Memory family:** attach new payload/ranking reproductions to #20 and the existing upstream issue. Preserve the lexical-filter and automatic-recall requirements rather than assuming a payload cap alone solves all nine reports.
- Other grouped issues are related reproductions, not proven identical causes. Add a canonical link/summary before proposing closure; keep subrequirements visible until their checks pass.
- #157 closes on installed capability proof. R06/R16 remain recurrence/compatibility investigations until target-image evidence exists.
- Newer reports after #162/#163 are not automatically stale: compare installed version and reproduce before deciding regression vs missing rollout.
- Exact duplicate routing is itself worth a regression test later: marketplace/direct fallback may both file after an ambiguous relay response. The matching report IDs prove duplication, not which routing failure caused it.

## Verification and deployment gates

1. Extend the relevant existing suites named above; add meaningful HTTP/native regressions where handler mocks cannot expose the defect. Run focused tests and affected-package typechecks for each implementation PR.
2. Browser-stack changes require before/after `bun run bench:browser` and a current-image native fixture receipt. Guidance changes require the applicable `bun run bench:agent` scenarios. Sandbox changes use `bun run bench:sandbox` when applicable.
3. Control-only patches need the instance update. CLI, image, or seed changes require `bun run images && bun run update` on existing desktops. Bundled nav code is desktop-side too; deploying only its control source does not update installed CLIs.
4. Control + dashboard contracts ship together where response shapes are consumed. Generate/review DB migrations only for actual schema changes (likely operation/revision persistence), rather than assuming every batch needs one.
5. Marketplace review changes deploy to their actual Worker/Pages owners. Do not equate a local parser test or a submitted tag with marketplace approval.
6. Close a canonical issue only with its exact acceptance evidence and deployed build/image identity. A shared transport fix may resolve several curl-52 reports, but each workflow still needs a read/start/close/save receipt check.

## Scope and evidence of this planning pass

Performed: GitHub inventory and comment review, open-PR check, targeted current-source inspection, upstream tracker status check, and a non-mutating jq expression reproduction (success on jq 1.7). The triage is a source-grounded implementation plan; live desktop failures and fixes were not exercised in this pass. GitHub issue state/labels and runtime deployments were not changed. No implementation tests are claimed from documentation review.
