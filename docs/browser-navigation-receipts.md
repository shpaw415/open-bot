# Browser navigation and pending-dialog receipts

Implementation scope: issues #174, #191, #197, #205 and #206. The initial plan is [pr-plan-browser-navigation-receipts.md](pr-plan-browser-navigation-receipts.md). Later additions: `dialog stay|leave`, the last-tab close guard and `tab new` for `data:`/`about:` URLs (#282, #302), and the console document scope (#293).

## Command contract

`ob-chrome navigate`, `tab new [URL]` and `reload` retain the successful top-level `url`, `title`, `heading`, and `text` fields. They also return `navigation` metadata. `tab new` takes `http(s)://`, `file://`, `data:` and `about:` URLs: the tab is always created blank and then navigated once, so a `data:text/html,…` page opens without a server (#302). Any other scheme is refused before anything is created with a typed receipt — `navigation.outcome:"failed"`, `dispatch:"not_sent"`, `code:"unsupported_url_scheme"`, exit 1 — never a bare stderr line that reads as success when stderr is dropped. `navigate` keeps its `http(s)://`/`file://` set and points at `tab new` for the others. The URL is observed from the target/document; `requestedUrl` is separately sanitized. A requested destination is never substituted as proof of arrival.

| Outcome | Meaning | Next action |
| --- | --- | --- |
| `ready` | Relevant committed document is readable. | Continue. |
| `loading` | Document/loader has not become readable within the observation budget. | Wait and inspect that target. |
| `blocked_dialog` | A native dialog was observed for this target/epoch. | Resolve it explicitly. |
| `failed` | A load failure, download rather than page arrival, or positively observed crash was reported. | Inspect the failure. |
| `unknown` | Dispatch/observation could not be verified, including context turnover or an ambiguous timeout. | Inspect before repeating anything. |

These mutating navigation commands exit zero only for `ready`. Other outcomes return a typed JSON receipt and a nonzero exit. Preflight usage/connection failures can retain their short stderr error without a page receipt, because no target/document was observed. `ob-page read` is an observation: it can exit zero with `navigation.outcome:"loading"`, zero page height and no elements when the root/body is not yet readable.

`tab close` (and `closetab`) refuses the last remaining page target: closing it exits Chromium and every open page with it (the next `navigate` relaunches the browser on `about:blank`). The refusal is `{refused:true, code:"last_tab", dispatch:"not_sent", tabs:1, nextAction:"tab close --last"}` with exit 1 and nothing closed; it needs a verified listing, and an unreadable one authorizes no close at all. `--last` (bare or indexed) states the intent and keeps the old `browserClosed:true` answer. An indexed close of a non-last tab is unchanged.

`navigation.dispatch` is `not_sent`, `acknowledged`, or `unknown`. A timeout is not evidence that the browser did nothing. For a newly created tab, `not_sent` can describe the requested page navigation even though blank-target creation was acknowledged: inspect the reported target instead of creating another tab blindly. Lost target-creation replies are `target_creation_unverified`; failed observation sockets on acknowledged targets are `new_target_observation_unavailable`.

Additional metadata includes target/browser epoch, frame/loader IDs when observed, observation and elapsed times, readable-root/body state, stable error code and `nextAction`. Metadata is bounded and sanitized using the existing privacy helpers.

Readability means an interactive/complete document with a readable root (and body for HTML). It does not promise application hydration, network idleness, or completed images/map tiles. Same-document navigation may omit a new loader ID.

## Protecting an authorized tab share

Follow the [desktop sharing guide](../images/opencode/seed/skills/desktop/tab-sharing.md) in a foreground conversation. Chrome can bring the source to the front while `tab list` marks the receiver as the active CLI target. Select by exact ID and verify focus before input.

```sh
ob-chrome --session SESSION tab list
ob-chrome --session SESSION share protect SOURCE_ID RECEIVER_ID
ob-chrome --session SESSION share status
# Only after stopping the stream
ob-chrome --session SESSION share release SOURCE_ID RECEIVER_ID
```

The commands reserve one pair per screen and browser lifetime. They neither start nor stop a stream. The reservation stores only the browser epoch and two target IDs. Status reports each target's presence and the tab list marks its role. Check both pages again before recovery because a navigation can reuse the same ID. A missing tab leaves its partner protected until release. A different browser invalidates the reservation.

While reserved, close aliases require an unprotected target's exact ID. A protected or ambiguous close returns `share_protected` with exit 1 even with `--last`. The memory sweep skips the pair. Protection does not block reloads, user actions, operating system input or profile switches. Keep tests in a scratch tab and end the share before handing over for sign-in.

Run `bun --no-env-file scripts/verify-browser-receipts.ts --share` with the local Chrome 159 desktop image. The isolated two-tab fixture exercises the native picker, the [private receiver helper](../images/opencode/seed/skills/desktop/tab-share.js), synthetic video and audio, scratch cleanup, a known receiver restart and hold refusals. Only that fixture assumes fixed chooser geometry. Ship the updated control prompt and desktop CLI, helper and seed guides together via `bun run images && bun run update`. No migration.

## Answering a native dialog

`ob-chrome dialog stay|leave` is the explicit, agent-authored answer to a native `alert`, `confirm`, `prompt` or `beforeunload` dialog (#282). `stay` cancels (`accept:false`) and keeps the page and its draft; `leave` accepts (`accept:true`), which on a `beforeunload` lets the blocked navigation or reload proceed. A `prompt` that is accepted needs `--text TEXT`; an `alert` only has `leave`; a dialog type the recorder could not classify is cancelled but never accepted.

| Exit | Meaning |
| --- | --- |
| 0 | The recorder's record went `closed`: the dialog is confirmed closed, whatever the page did next. |
| 1 | Refusal, nothing sent: `no_dialog` (no known dialog on this tab — idempotent), `prompt_text_required`, `alert_only_leave`, `dialog_type_unknown`, or `answer_rejected` (the browser refused the answer). |
| 2 | The answer was handed over but the recorder still reports the dialog open, lost coverage, or never took the answer. It is never resent; inspect with `ob-page read` or the screen. |

The receipt is `{url, title, heading?, text?, dialog:{type, hasBrowserHandler}, action, state: closed|open|unknown, code?, note?, navigation:{outcome, dispatch, documentChanged?}}`. `navigation` uses the vocabulary above and is observed only after the close: `outcome` is the readable state of the page the answer left behind (`ready`, `loading` when a released navigation is still committing, `blocked_dialog` when another dialog opened), `dispatch` says whether the answer was acknowledged, not applied, or unknown, and `documentChanged` is present when the loader before the answer is known (from the recorder's document marker) — `true` after a `leave` that released a navigation, `false` after a `stay`.

The answer is not sent from the CLI's own socket. Measured on Chrome 158: `Page.handleJavaScriptDialog` is honored only from a session whose Page domain was enabled when the dialog opened; a session that attaches later is answered `No dialog is showing`, and its `Page.enable` — like every other call on that session — blocks until the dialog closes. The screen's recorder holds that one enabled session, so the verb writes a one-shot `dialog-answer.json` (`{nonce, targetId, browserEpoch, sequence, accept, promptText?, expiresAt}`), the recorder's loop sends `Page.handleJavaScriptDialog` on its own socket and answers in `dialog-answer-result.json`, and the CLI confirms by polling the dialog record. The request names the exact dialog (record sequence), tab and browser epoch and expires; a stale, late or mismatched request is refused by the recorder and a request the recorder never took is withdrawn by the CLI, so nothing can answer a later dialog on an old request. The typed answer text rides the request file and the protocol only: it never enters the dialog record, the event journal or the receipt.

Known limit: the recorder must have been attached to the tab when the dialog opened. A dialog that opens before it attaches (a tab that became active less than a second earlier, or a recorder that was restarted) leaves the record `unknown`, and `dialog` answers `no_dialog`; the native fallback remains `ob-vnc key Escape`. No other command answers a dialog.

## Console scope

`ob-chrome console` reads the active tab's current document by default (#293): entries since the last cross-document main-frame navigation of that tab. Same-document navigations (hash change, `pushState`) keep the scope. The recorder stamps that start in `document.json` — at each main-frame `Page.frameNavigated`, and at attach from the page's own `performance.timeOrigin` — and the line states what was read: `scope` (`document`, `since`, `all`, or `journal` when the recorder has no marker for the active tab, with a `note`) and `window:{since, shown, total}`. Rows carry `ts`; `n` is the row's position in the printed window, not a repeat count. `--all` scans the whole journal (rotated file included), `--since ISO|+5m` bounds it in time (zone-less date-times are UTC), `--origin URL` keeps one origin, and `--level`/`--limit` still apply.

## Recovery behavior

- Main-frame/loader correlation keeps the previous non-about URL from being accepted as destination arrival.
- New-tab creation opens a blank target and sends one `Page.navigate` rather than navigating in both HTTP creation and CDP.
- A valid empty page-target listing can authorize a new target for explicit navigation. An HTTP failure or malformed listing cannot.
- Known built-in inspection probes can retry context turnover within their deadline. Arbitrary caller-authored eval is attempted once, including when its context disappears.
- Reload is attempted once. An ambiguous `Page.reload` error does not fall back to `location.reload()`.
- A live target is not closed because JS inspection timed out. These paths no longer sweep other targets and replay an action after an uncertain observation.
- Native beforeunload, alert, confirm and prompt dialogs are never accepted/dismissed automatically; the only path is the explicit `dialog stay|leave` command above. User-held screens retain their existing input gate.

Successful eval and `eval --raw` retain their explicit result contract. A blocked/unverified eval exits nonzero with a typed receipt rather than a fabricated result. Check the exit code before parsing a failed `--raw` invocation as an application answer.

## Persistent native-dialog observations

The passive per-screen recorder enables Page observation before Runtime/Log/Network. This matters because a new CDP connection can itself block at `Page.enable` when a native beforeunload dialog is already open.

Each target's atomic `~/.open-bot/devtools/<session>/dialog-<target>.json` receipt is bound to the browser epoch and recorder owner. Only dialog type, browser-handler availability, observation time and correlation metadata are retained. `message`, `defaultPrompt`, and closed-event `userInput` never enter the file or event log through this observation path.

Open records have no age-based expiry: a modal can legitimately stay open. Reconnect/owner death marks coverage unknown; unknown does not mean closed. Target/epoch mismatches cannot explain another target's state. A known open dialog pauses recorder JS heartbeats and viewport work so a blocked renderer is not misclassified and repeatedly reattached.

`hasBrowserHandler:false` is exposed rather than hidden. Do not assume a visible native dialog in that case or auto-accept it to resume execution. The integration verifier confirms the supported headful image retains its browser handler, that `dialog stay` cancels without losing the draft, and that `dialog leave` releases the blocked reload exactly once.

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

The verifier covers delayed SSR, redirects and sanitized URLs, same-document navigation, a real failed load, missing-root reads, immediate asynchronous post-navigation eval, authored context-loss side effects executed once, a real trusted-interaction beforeunload guard, persistent modal detection by a later CLI, explicit cancellation/exact draft preservation through `dialog stay`, a `dialog leave` that releases the reload exactly once, a typed `prompt` answer reaching the page, an `alert` (only `leave`), the idempotent `no_dialog` refusal, a dialog that opened before the recorder attached (`no_dialog`, then native Escape still closing it), no deferred blocked eval, dialog/prompt/answer-text retention privacy, preservation of a blocked live target, and a positively observed renderer crash followed by explicit new-target recovery. Since #302/#282/#293 it also covers the refused and `data:` tab creation, the console document scope and its `--all`/`--since`/`--origin`/`--level` refinements, a non-last-tab close, and the last-tab refusal with `--last`. It counts fixture route effects and native dialog openings; synthetic DOM beforeunload dispatch is not used as a substitute for a native confirmation.

The native run on **Chrome/158.0.8127.88** passes **72 assertions** (36 before #302/#282/#293). In that short offline fixture, five-sample medians were 18 ms/19 ms for image-baseline URL/page reads and 18 ms/24 ms for candidate reads. Those are fixture diagnostics, not a general performance guarantee. Earlier runs under different load had different values; correctness does not rely on a latency threshold.

## Rollout

No DB migration or dashboard change is required. The CLI/CDP/recorder and seed skill are desktop payload; the injected screen instruction also changes in control. Build/update in the normal order, restart passive recorders so their Page observation is active, and verify installed hashes plus the delayed-document/native-dialog cases. Preserve busy turns and user-held screens; do not force a desktop restart just to refresh passive observations.

This PR's controlled fixture validates the candidate without deploying it over the user's live desktop. Agent-model behavioral benchmarks against the shared desktop are not claimed by these CLI/native tests.

## Separate follow-ups

Action-change verification and empty-field clearing, numbered-tab identity, native key/pointer/clipboard delivery, ambiguous OTP classification, council generations, durable thread-start receipts, and upstream memory replacement remain separately tracked. This change does not claim those reports are fixed.
