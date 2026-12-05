# Browser action receipts

Implementation candidate for #175, #176 and #210, following [the approved implementation plan](pr-plan-browser-action-verification.md). Navigation/dialog behavior remains documented in [browser-navigation-receipts.md](browser-navigation-receipts.md).

## CLI contract

`ob-page --session SESSION click ID` and `type ID TEXT` keep their normal page-view fields when the post-action read succeeds and add an `action` receipt:

```json
{
  "kind": "click",
  "targetId": "n7",
  "dispatch": "acknowledged",
  "verification": "observed_change",
  "changes": ["target_aria", "control_state"],
  "coverage": "bounded",
  "nextAction": "none"
}
```

This example is the `action` member, not a new wrapper around the existing page view. A failed post-action read can instead return sanitized navigation metadata plus the action evidence. Acknowledged positive evidence is retained; an unreadable subsequent page does not erase it or replay the mutation.

| Exit | Meaning | Caller action |
| --- | --- | --- |
| 0 | Relevant sampled change, or a supported exact typing postcondition. | Inspect the receipt and continue as appropriate. |
| 2 | Issued/possibly-issued action is inconclusive. | Inspect; do not automatically retry or switch to native input. |
| 1 | Definite refusal, missing target, usage or preflight error. | Resolve the refusal or refresh targets. |

`dispatch` is `not_sent`, `acknowledged` or `unknown`. `verification` is `not_attempted`, `inconclusive`, `observed_change` or `postcondition_met`. Reasons and next actions are allowlisted; arbitrary sampled values or page exception text are not copied into action metadata.

`type ID ""` is a valid explicit empty replacement. Missing TEXT is a usage error before acquiring a browser. Spaces, Unicode and dash-prefixed literal text survive the shell wrapper. A supported value-bearing control must retain the exact requested value after the 200 ms reconciliation observation. Clearing an already-empty field can satisfy that condition without a change. Reverted or differently formatted values are inconclusive, not silently retyped. Ordinary `type` refuses sensitive fields; `type-secret` keeps its separate stdin/origin contract.

DOM click/setter/input/change dispatch is not trusted native input, application hydration, business success or durable server acceptance. Observed changes can coincide with concurrent activity and do not prove causality. An application-specific operation may need a later explicit check.

## Scoped observations and budgets

`nav/action-observation.ts` supplies one renderer operation and a narrow result normalizer for both the CLI and CDP driver. It samples:

- Target pressed/expanded/checked/selected state.
- Nearby/form controls and up to four `aria-controls` regions.
- Root class, theme/color-scheme and style attributes.
- Relevant images' `src`/`currentSrc`, including query-only tile identity changes.
- Relevant text content, navigation and scoped dialog changes.

Scope prefers the nearest form, fieldset, region/group, section/article/main, Leaflet container or explicit `data-obnav-scope`; otherwise it uses the immediate parent (the target itself when directly under body). Shadow roots and accessible same-origin frames can be sampled. Cross-origin/unsupported frame coverage and budget exhaustion are partial. Unrelated `time`/live-region activity is excluded; no global body-text-length success shortcut remains.

Each sample visits at most 512 nodes, retains up to 8,192 text code units, 128 controls and 64 images; ordinary attributes/values cap at 512 and image/navigation identities at 4,096 code units. A click observes for at most 500 ms after dispatch, polling every 50 ms. CDP action initialization, dispatch and post-read share a six-second host deadline. The generated script also checks its absolute expiry before mutation, so queued code cannot later dispatch after the operation's deadline. Large or unresponsive page code can still make host observation unavailable; that remains unknown, never proof that nothing happened.

Sensitive controls are reduced to fixed filled/empty state. Samples remain transient in the renderer; only allowlisted change categories and coverage leave it. There are no before/after values, secret lengths, image URLs or their hashes in action receipts. Existing recorder URL sanitization and page-view masks remain in effect. Explicit authored eval retains its opt-in value contract.

## One-shot consumers

- Direct `ob-page` issues one action. Only built-in inspection may retry context turnover.
- `connectCdp().act` no longer loops and reissues an unverified click. It checks current session binding/holds and native-dialog evidence before action dispatch. Lost replies/context teardown remain unknown.
- The System1 loop consumes CDP action evidence and stops on an inconclusive/refused result without another decision or native-fallback instruction. Supported positive evidence is retained when a later probe fails. Legacy/native drivers can still return no observation; that return is not converted into verified CDP evidence.
- No path here closes/replaces the target, reloads, accepts a dialog or repeats an uncertain input to repair an observation.

## Verification

```sh
bun test --isolate apps/control/src/nav images/opencode/ob-page.test.ts
bun scripts/verify-browser-receipts.ts --actions
bun scripts/verify-browser-receipts.ts
bun test --isolate --parallel=2
bun run typecheck
bun scripts/gen-agents.ts --check
git diff --check
```

The action-native mode reuses the existing offline disposable headful container/profile lifecycle, mounts no user volumes/credentials, and runs the real shell CLI plus actual CDP driver/loop. Fixtures count input/click effects independently, use local tile images, lose a real browser reply after a handler executes, and explicitly cancel their own native modal. Coverage includes empty/already-empty/Unicode/space/dash input, controlled reversion/formatting, ARIA/other controls/theme/images/equal-length text, no-op with clock, missing/disabled/covered/replaced targets, shadow/iframe paths, hold/binding changes, scan limits, failed post-read and context loss. Fixture counters prove one-shot effects independently of receipts.

The original native verifier protects navigation/dialog/draft compatibility. Fixture timings are isolated diagnostics, not shared-desktop latency or model-behavior proof. The real-model `bench:agent` harness targets the live control/desktop and is not run against this undeployed candidate; its behavior must be rechecked at an authorized isolated model-enabled rollout. The scripted System1 fixture verifies the real loop/driver boundary, not model decision quality.

Final candidate validation on 2026-12-05: **2,425 tests passed, 2 skipped, zero failures** across 254 files (9,382 assertions), with every workspace typecheck passing. The focused navigation/wrapper run passed 203 tests. On **Chrome/158.0.8127.88**, action-native mode passed **73 assertions**, and the navigation/dialog compatibility verifier passed **36**. All owned fixture containers were removed. Changed-file Biome, generated skills-index and whitespace checks passed. The last isolated compatibility timing sample measured baseline URL/page-read medians of 72/61 ms and candidate 43/62 ms; these load-sensitive diagnostics are not a performance improvement claim.

## Rollout and remaining scope

No DB migration or dashboard change. Rebuild/update the desktop browser payload and seed guidance; preserve busy turns and user-held screens. A compatible hot update must include the new module with its callers and verify installed hashes. The recorder itself has no new action-observation loop in this batch; restart it only if its loaded payload needs refreshing. Verify actual CLI exit/receipt behavior on a harmless synthetic page before closure.

Native keyboard/pointer/clipboard/popover delivery, numbered tabs, OTP classification, council lifecycle/generations, and upstream memory consistency remain separate. Candidate fixture verification does not deploy the change to the current shared desktop or close its issues.
