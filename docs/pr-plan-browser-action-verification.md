# Next wave: browser action verification and empty-field clearing

Planning snapshot: 2026-12-05, `main` at `6d1e44974a8017973b5b7755301f74708703d3d6`. PR [#257](https://github.com/shpaw415/open-bot/pull/257) is merged and its tested payload is deployed to the current instance. Its issues #174, #191, #197, #205 and #206 are closed. This document plans the next implementation; it does not implement or close the issues below.

Implementation update (2026-12-05): the `fix/browser-action-verification` candidate now implements this plan. See [the action receipt contract and verification record](browser-action-receipts.md): 2,425 repository tests passed (2 skips), 73 native action assertions and 36 navigation/dialog compatibility assertions passed. Candidate validation has not deployed it to the live shared desktop; the three issues stay open pending implementation review/rollout.

## Proposed implementation PR

- **Title:** Fix browser action verification and empty-field clearing
- **Branch:** `fix/browser-action-verification`
- **Base:** latest `origin/main` when implementation starts
- **Priority:** P1; the next C2 batch (R10/R11) from [the backlog plan](github-backlog-plan-2026-12-04.md).
- **Size:** small-to-medium; argument parsing, one shared action-observation contract, both CDP consumers and executable fixtures.
- **Goal:** distinguish action dispatch from bounded observation, recognize the reported control/image/theme changes, and avoid repeating an action because its effect was not observed.

| Issue | Fresh issue evidence | Required acceptance |
| --- | --- | --- |
| [#175](https://github.com/shpaw415/open-bot/issues/175) | One service-type click changed `aria-pressed` and other inputs while returning no-change. | A single click observes the ARIA/control changes without requiring body-text changes. |
| [#176](https://github.com/shpaw415/open-bot/issues/176) | `ob-page type ID ""` prints usage; non-empty replacement works. | Distinguish an absent text argument from an explicitly empty one through the real wrapper and CLI. |
| [#210](https://github.com/shpaw415/open-bot/issues/210) | Leaflet tile sources changed zoom and the root class changed theme after clicks reported no-change. | Observe image-source and root-theme changes; inconclusive receipts direct inspection rather than a duplicate click. |

The reports have distinct acceptance cases. A shared limited signature is a source-backed explanation, not proof of every historical application's exact runtime cause.

## Current code evidence on the merged base

| Location | Observation | Implementation consequence |
| --- | --- | --- |
| `images/opencode/ob-page.sh`, final exec | It already forwards arguments using `"$@"`. | First prove empty-string preservation in a wrapper fixture; do not replace correct shell quoting unnecessarily. |
| `nav/page.ts`, click/type branch | `text: process.argv[6] ?? ""` collapses missing and empty; `!action.text` then rejects both. | Parse presence before constructing the action. An empty argument is valid; missing text remains usage error. |
| `nav/cdp.ts`, `actionScript(click)` | Snapshot samples URL/title, dialog count, body-text length and a few target fields. It omits `aria-pressed`, other controls, equal-length text changes, root theme and image sources. | Introduce bounded, scoped observations and explicit coverage. Body-text length alone is insufficient. |
| `nav/cdp.ts`, `connectCdp().act` | A two-attempt loop repeats the action script after an `unverified:` result, even when the first script already clicked. Context-loss exceptions can instead return as successful action completion. | Eliminate automatic post-dispatch replay and fabricated verification; pre-dispatch checks may be re-observed without clicking. |
| `nav/page.ts`, unverified branch | Error advice suggests retrying with `ob-vnc` despite an already-issued action. | Replace this with structured dispatch/verification and an inspect-first next action. |
| `nav/loop.ts`, `Driver.act` and action handling | Driver returns `Promise<void>`; the loop separately uses `pageKey` and only recognizes covered-target errors. | Carry action evidence into the CDP-backed loop without dropping existing stop/human-check rules or claiming native-delivery proof. |
| `nav/cdp.test.ts`, click/type tests | Current checks largely inspect generated source strings. | Keep useful syntax guards, but add executed scripts, real argv and side-effect-count regressions. |

PR #257's `PageSession`, dialog bindings, failure receipts, null-safe reads and privacy helpers are the starting point. Its one-shot behavior for authored eval/navigation must remain covered. `connectCdp().navigate` has a separate older readiness path; rewriting that path is outside this action-focused batch.

## Proposed action receipt and compatibility

Keep the successful page-view fields at their current top level; add a bounded `action` member. Final names should be committed in the first implementation commit and shared by the CLI and CDP driver.

```ts
type ActionObservation = {
  kind: "click" | "type"
  targetId: string
  dispatch: "not_sent" | "acknowledged" | "unknown"
  verification:
    | "observed_change"
    | "postcondition_met"
    | "inconclusive"
    | "not_attempted"
  changes: string[] // Allowlisted categories only; no sampled values or URLs.
  reason?: string // Stable code, not page-provided error text.
  coverage: "bounded" | "partial" | "unavailable"
  nextAction: "none" | "inspect" | "refresh_targets" | "resolve_dialog"
}
```

- `acknowledged` means the action call reached its dispatch/return boundary. It is not proof of application success, trusted native input, network completion or durable server acceptance.
- `observed_change` means relevant sampled state changed within the observation window. It does not prove business semantics or causality from concurrent background activity.
- `postcondition_met` applies to a supported explicit condition, such as a value-bearing control matching an empty replacement. Clearing an already-empty field can satisfy that condition without a change. Do not treat an arbitrary formatted-but-different value as an exact-match result; preserve/document any existing weaker typing behavior separately.
- Missing/covered/disabled targets are `not_sent`/`not_attempted`. A timeout or context loss after possible dispatch is `unknown`/`inconclusive`, never permission to click again.
- Acknowledged dispatch with no sampled change is `inconclusive`, not proven application failure. Partial coverage cannot establish that nothing changed elsewhere.
- Proposed exits: **0** for observed change or supported postcondition met; **2** for an inconclusive issued/possibly-issued action; **1** for definite refusal, usage or connection/preflight failure. Test and document this new distinction for callers that chain with `&&`; do not turn every dispatch into exit 0.
- An inconclusive or failed post-action read still returns the action receipt when available, even if a normal page view cannot be obtained. Reuse sanitized navigation/dialog evidence instead of replacing it with a generic error.
- `changes` is capped and contains categories such as `target_aria`, `control_state`, `root_theme`, `image_source`, `content`, `navigation` and `dialog`, never raw before/after data. Keep secrets out of observations and diagnostic errors.

## Implementation sequence

### 1. Presence-aware ordinary text input

Add a small tested argument parser in `nav/page.ts` (or the shared action module). Preserve `""`, spaces, Unicode and leading-dash literal text. Reject absent text and unsupported extra arguments with the documented usage error. Use the existing value setter/input/change path and verify that clearing stays cleared after framework reconciliation. A refused or reverted value must not be silently retried.

Exercise the actual `ob-page` wrapper with a fake Bun argv sink, then the real CLI against a non-secret controlled textarea. Confirm the empty argument survives the wrapper; do not infer that it does from source inspection alone. Keep `type-secret`'s stdin/origin/field restrictions unchanged.

### 2. Shared bounded action observation

Use a focused module such as `nav/action-observation.ts` for receipt types, result normalization and renderer-side sampling. Retain target fingerprint re-resolution, composed-tree occlusion checks, disabled checks and relevant document identity.

Sample before dispatch, issue one action, then observe under one absolute deadline. Start with a short observation window comparable to the current 350 ms wait and a documented upper bound; poll only read-only samples. Record elapsed/coverage diagnostics where useful, and keep every protocol call within the operation's remaining deadline. Do not block on network idle or wait for all images to finish loading.

Include the reported effects within explicit node/text/output budgets:

- Target `aria-pressed`, expanded/checked/selected state and applicable checked/selected properties.
- Relevant nearby/form controls, including values changed by the clicked control. Use bounded traversal with explicit frame/shadow-root coverage; unsupported/cross-origin scopes remain partial.
- Root theme class/selected theme attributes and the equivalent root in a supported target document.
- Relevant rendered image `src`/`currentSrc` and bounded image/layer attributes for tile replacement. Compare source identity in the renderer; neither raw URLs, query values, data URLs nor their hashes become receipt data. A query-only tile-source change must still be detectable internally.
- Bounded relevant text content, not just its length, plus URL/title/dialog changes when supported. Sampling unrelated clocks/animations is not sufficient proof that the requested action succeeded.

Do not add a full-DOM dump or another persisted browser log. Sensitive controls use existing classification and fixed filled/empty masking before any retained signature. Do not emit credential values, lengths or value hashes. Output only change categories and coverage; compare any necessary transient image identity locally and discard it. Use the established URL/text sanitizers for ordinary page-view metadata.

### 3. Consume the same result in both action paths

- `ob-page click/type`: normalize the renderer result, attach action evidence to a successful view or a typed failure, apply the exit policy, and replace retry advice with inspection guidance.
- `connectCdp().act`: separate preflight observation from mutation dispatch. Remove the two-attempt re-dispatch after no-change/value-reverted/unknown outcomes. A recheck of an overlay is allowed only while dispatch is proven `not_sent` and within the deadline; a disappearing cover does not authorize a second previously-issued click.
- `nav/loop.ts`: adapt `Driver.act` results and both consumers/tests explicitly. Native/VNC adapters may report dispatch-only/unsupported verification; absence of evidence cannot be converted to observed change. The loop should stop or re-inspect on an inconclusive issued CDP action, without invoking native fallback or automatically reissuing that action under another model decision.
- Preserve existing human-check limits, native-dialog handling, held-screen refusal and stale-binding protections. An explicit later caller action is separate from internal replay.
- Context turnover after dispatch returns uncertainty plus bounded same-target inspection when possible. Do not automatically navigate, replace/close a tab or infer successful delivery from context loss.

### 4. Executable verification and narrow guidance update

Extend the existing disposable headful fixture infrastructure or add an action-specific sibling using the same isolated-container lifecycle. Use a loopback-only fixture and synthetic state; public map/provider endpoints are unnecessary. Local tiled images with controlled `src`/`currentSrc` changes reproduce the image-state acceptance case without external traffic. Count handler executions independently of the CLI's receipt.

Update desktop guidance and the relevant `AGENTS.md` contract only after implementing the receipt: explain exit 2, empty clearing, inspect-first inconclusive outcomes, and DOM dispatch versus trusted native input. Review existing callers before changing output shape or retry semantics.

## Acceptance matrix

| Fixture / fault | Required result |
| --- | --- |
| Ordinary input/textarea, `type ID ""` through the real wrapper | Empty argument is accepted; field remains empty after reconciliation; one input operation. |
| Missing text, spaces, Unicode and dash-prefixed literal | Only absent/invalid argv fails usage; supplied text survives intact. |
| Already-empty field; controlled field reverting after clear | First can report postcondition met; reversion remains explicit and is not retried. |
| Button changing only `aria-pressed` and other form values | `observed_change` with safe categories; handler count exactly one (#175). |
| Equal-length replacement in relevant content | Detected despite unchanged text length. |
| Root-class/theme-attribute toggle; delayed local tile source change | Bounded positive observation, one handler execution; no image URLs in receipt (#210). |
| No-op or unobservable handler; unrelated clock/animation | Inconclusive issued action; no second click and no native retry recommendation. |
| Covered, disabled or missing target | Definite not-sent receipt; zero handler executions. |
| Target replaced between samples; supported shadow/same-origin iframe; scan budget exhausted | Re-resolution stays unambiguous; explicit partial/unavailable coverage when necessary; no action on a different target. |
| Lost protocol reply, context teardown, post-action read failure | Unknown/inconclusive retained evidence; handler count at most one in both CLI and driver/loop paths. |
| Pending native dialog, held screen or changed session binding | Existing refusal/ownership/draft guarantees remain intact; no dispatched input. |
| Synthetic password/OTP/autofill and opaque image URLs | No values, secret lengths, hashes or opaque URLs in action receipts/errors/logs; existing field masks remain unchanged. |

A positive source-string assertion is not sufficient. Tests must execute the generated script, invoke the wrapper with real argv and exercise the actual CDP-backed driver. Independent fixture counters establish one-shot effects; a receipt alone does not.

## Files and reviewable commits

One implementation PR with three reviewable commits:

1. Presence-aware ordinary type arguments and wrapper/real-field regression (#176).
2. Shared bounded action observation, CDP driver/loop integration and receipt/exit tests (#175/#210).
3. Real-browser fault/side-effect fixtures, privacy regressions, guidance and rollout documentation.

Likely files: `nav/page.ts`, `nav/cdp.ts`, new `nav/action-observation.ts`, `nav/loop.ts`, their existing tests, wrapper tests under `images/opencode/`, and the fixture scripts. Inspect native adapters when changing the shared driver interface. Reuse `nav/privacy.ts` and `nav/page-state.ts`; avoid a second dialog or recovery state machine.

## Validation, rollout and closure gates

For implementation, run:

```sh
bun test --isolate apps/control/src/nav
bun run --cwd apps/control typecheck
bun scripts/verify-browser-receipts.ts
bun test --isolate --parallel=2
bun run typecheck
bun scripts/gen-agents.ts --check
git diff --check
```

Add the new action-native verifier command once it exists and record the actual browser/image versions. Measure before/after with `bun run bench:browser` only when a safe throwaway screen is available; otherwise use isolated fixture timing and identify that limitation. Changed seed guidance also needs the relevant `bench:agent` scenarios on disposable supported sessions, without displacing active/held screens.

No DB migration or dashboard change is expected. The main rollout is desktop browser modules and seed guidance; deploy any changed control prompt line first. Build the image, preserve busy turns/held screens, verify installed hashes, and restart only affected passive processes when required by actual recorder changes. Smoke-test with synthetic fields rather than a user's forms. Full container replacement can wait for a safe idle restart if a compatible hot payload is deployed and verified.

Keep #175/#176/#210 open while this is only a plan. Add closing references in the implementation PR only after the matching executable acceptance cases pass. Close each issue after merge and deployed capability verification, with receipt/command-count evidence and any retained coverage limits. A new observation helper does not by itself establish native input correctness.

## Separately queued follow-ups

- Stable numbered tab targeting: #215 (C3).
- Native keys, pointer/popovers and clipboard delivery: #172/#204/#199, #198/#202/#203/#207, and newer #230/#231/#232/#240/#244/#247/#253; confidential paste #184/#228/#229 stays a separate capability change.
- New council observation recurrences #242/#243/#258 and durable start receipts #185/#213 require current listener/status/session-identity evidence; unknown status must not create a replacement writer.
- Generation-aware queued council returns #238/#239/#255 require lifecycle/queue invalidation and current-result acknowledgement, rather than suppressing all late failures or progress.
- Screen availability #235/#236/#248/#250/#252, stale preview entry #249, skill validation #251, and skill synchronization recurrence #234 remain open for their respective owners/batches. These newer reports are not closed by the older reliability merge.
- Ambiguous OTP classification #237/#246, capture/console diagnostics #209/#211, install/review work and upstream memory consistency retain their existing scopes.

This planning pass read fresh GitHub issue bodies/comments and the merged source. It did not run new application/browser fixtures or claim any of these next-wave defects fixed. Validation of this documentation PR covers references, source anchors, scope and whitespace only.
