# Browser navigation and pending-dialog receipts

Implementation scope: issues #174, #191, #197, #205 and #206. The initial plan is [pr-plan-browser-navigation-receipts.md](pr-plan-browser-navigation-receipts.md).

## Command contract

`ob-chrome navigate`, `tab new [URL]` and `reload` retain the successful top-level `url`, `title`, `heading`, and `text` fields. They also return `navigation` metadata. The URL is observed from the target/document; `requestedUrl` is separately sanitized. A requested destination is never substituted as proof of arrival.

| Outcome | Meaning | Next action |
| --- | --- | --- |
| `ready` | Relevant committed document is readable. | Continue. |
| `loading` | Document/loader has not become readable within the observation budget. | Wait and inspect that target. |
| `blocked_dialog` | A native dialog was observed for this target/epoch. | Resolve it explicitly. |
| `failed` | A load failure, download rather than page arrival, or positively observed crash was reported. | Inspect the failure. |
| `unknown` | Dispatch/observation could not be verified, including context turnover or an ambiguous timeout. | Inspect before repeating anything. |

These mutating navigation commands exit zero only for `ready`. Other outcomes return a typed JSON receipt and a nonzero exit. Preflight usage/connection failures can retain their short stderr error without a page receipt, because no target/document was observed. `ob-page read` is an observation: it can exit zero with `navigation.outcome:"loading"`, zero page height and no elements when the root/body is not yet readable.

`navigation.dispatch` is `not_sent`, `acknowledged`, or `unknown`. A timeout is not evidence that the browser did nothing. For a newly created tab, `not_sent` can describe the requested page navigation even though blank-target creation was acknowledged: inspect the reported target instead of creating another tab blindly. Lost target-creation replies are `target_creation_unverified`; failed observation sockets on acknowledged targets are `new_target_observation_unavailable`.

Additional metadata includes target/browser epoch, frame/loader IDs when observed, observation and elapsed times, readable-root/body state, stable error code and `nextAction`. Metadata is bounded and sanitized using the existing privacy helpers.

Readability means an interactive/complete document with a readable root (and body for HTML). It does not promise application hydration, network idleness, or completed images/map tiles. Same-document navigation may omit a new loader ID.

## Recovery behavior

- Main-frame/loader correlation keeps the previous non-about URL from being accepted as destination arrival.
- New-tab creation opens a blank target and sends one `Page.navigate` rather than navigating in both HTTP creation and CDP.
- A valid empty page-target listing can authorize a new target for explicit navigation. An HTTP failure or malformed listing cannot.
- Known built-in inspection probes can retry context turnover within their deadline. Arbitrary caller-authored eval is attempted once, including when its context disappears.
- Reload is attempted once. An ambiguous `Page.reload` error does not fall back to `location.reload()`.
- A live target is not closed because JS inspection timed out. These paths no longer sweep other targets and replay an action after an uncertain observation.
- Native beforeunload, alert, confirm and prompt dialogs are never accepted/dismissed automatically. User-held screens retain their existing input gate.

Successful eval and `eval --raw` retain their explicit result contract. A blocked/unverified eval exits nonzero with a typed receipt rather than a fabricated result. Check the exit code before parsing a failed `--raw` invocation as an application answer.

## Persistent native-dialog observations

The passive per-screen recorder enables Page observation before Runtime/Log/Network. This matters because a new CDP connection can itself block at `Page.enable` when a native beforeunload dialog is already open.

Each target's atomic `~/.open-bot/devtools/<session>/dialog-<target>.json` receipt is bound to the browser epoch and recorder owner. Only dialog type, browser-handler availability, observation time and correlation metadata are retained. `message`, `defaultPrompt`, and closed-event `userInput` never enter the file or event log through this observation path.

Open records have no age-based expiry: a modal can legitimately stay open. Reconnect/owner death marks coverage unknown; unknown does not mean closed. Target/epoch mismatches cannot explain another target's state. A known open dialog pauses recorder JS heartbeats and viewport work so a blocked renderer is not misclassified and repeatedly reattached.

`hasBrowserHandler:false` is exposed rather than hidden. Do not assume a visible native dialog in that case or auto-accept it to resume execution. The integration verifier confirms the supported headful image retains its browser handler and that native Escape cancels without losing the draft.

## Verification

Focused regression command:

```sh
bun test --isolate apps/control/src/nav
bun run --cwd apps/control typecheck
```

The repository has cross-file global/mock contamination in a monolithic test run. Use the existing verified full-suite mode:

```sh
bun test --isolate --parallel=2
bun run typecheck
```

Final branch validation: **2,418 passed, 2 skipped, zero failures** across 252 files (9,345 assertions). All workspace typechecks and changed-file Biome checks passed. The focused isolated navigation run passed 196 tests.

Explicit native integration verifier:

```sh
bun scripts/verify-browser-receipts.ts
```

It uses `open-bot-opencode:local` (override with `OB_BROWSER_FIXTURE_IMAGE`), creates its own disposable 2 GiB/2-core headful desktop with networking disabled, and mounts no desktop volumes or credentials. It starts a loopback-only fixture server, measures the image baseline, copies the candidate browser payload, and tests the actual CLI. Cleanup removes only that verifier's random-named container.

The verifier covers delayed SSR, redirects and sanitized URLs, same-document navigation, a real failed load, missing-root reads, immediate asynchronous post-navigation eval, authored context-loss side effects executed once, a real trusted-interaction beforeunload guard, persistent modal detection by a later CLI, native cancellation/exact draft preservation, no deferred blocked eval, prompt-text retention privacy, preservation of a blocked live target, and a positively observed renderer crash followed by explicit new-target recovery. It counts fixture route effects and native dialog openings; synthetic DOM beforeunload dispatch is not used as a substitute for a native confirmation.

The final native run on **Chrome/158.0.8127.88** passed **36 assertions**. In that short offline fixture, five-sample medians were 18 ms/19 ms for image-baseline URL/page reads and 18 ms/24 ms for candidate reads. Those are fixture diagnostics, not a general performance guarantee. Earlier runs under different load had different values; correctness does not rely on a latency threshold.

## Rollout

No DB migration or dashboard change is required. The CLI/CDP/recorder and seed skill are desktop payload; the injected screen instruction also changes in control. Build/update in the normal order, restart passive recorders so their Page observation is active, and verify installed hashes plus the delayed-document/native-dialog cases. Preserve busy turns and user-held screens; do not force a desktop restart just to refresh passive observations.

This PR's controlled fixture validates the candidate without deploying it over the user's live desktop. Agent-model behavioral benchmarks against the shared desktop are not claimed by these CLI/native tests.

## Separate follow-ups

Action-change verification and empty-field clearing, numbered-tab identity, native key/pointer/clipboard delivery, ambiguous OTP classification, council generations, durable thread-start receipts, and upstream memory replacement remain separately tracked. This change does not claim those reports are fixed.
