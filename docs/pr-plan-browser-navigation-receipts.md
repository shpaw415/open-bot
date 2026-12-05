# Next PR: browser navigation readiness and pending-dialog receipts

Planning snapshot: 2026-12-05, current `main` at `c28e140`. The previous privacy, skill, council and screen batch is committed and deployed. All five issues below remain open; no PR is currently open.

## Proposed PR

- **Title:** Fix browser navigation readiness and pending-dialog receipts
- **Branch:** `fix/browser-navigation-receipts`
- **Base:** latest `origin/main` when implementation starts
- **Priority:** P1
- **Size:** medium; one navigation/observation state machine, recorder integration, and a controlled browser fixture suite
- **Goal:** report what the browser actually did, distinguish loading/dialog/failure/unknown states, and preserve unsaved work during ambiguous observations.

| Issue | Required outcome |
| --- | --- |
| [#197](https://github.com/shpaw415/open-bot/issues/197) | Navigation waits for the relevant document to be readable or explicitly reports loading. Early `ob-page read` is null-safe. |
| [#191](https://github.com/shpaw415/open-bot/issues/191) | Fresh-tab recovery reports the observed target URL/state; requested URL is never fabricated as successful arrival. |
| [#174](https://github.com/shpaw415/open-bot/issues/174) | Post-navigation inspection resolves the current main-frame context. Context teardown is distinguished from a crash; arbitrary eval is not replayed. |
| [#205](https://github.com/shpaw415/open-bot/issues/205) | Eval distinguishes an observed pending native dialog from an unresponsive or unverified renderer. |
| [#206](https://github.com/shpaw415/open-bot/issues/206) | Reload reports a pending beforeunload confirmation without accepting it, closing the tab, or discarding the draft. |

These belong together: navigation completion, execution-context turnover, and browser-native dialogs currently share the same incomplete observations and destructive fallback paths. All are owned by the desktop browser stack; this PR does not depend on an upstream OpenViking change.

## Current code evidence

- `apps/control/src/nav/chrome.ts`, `navigateLive`: after `Page.navigate`, a non-about URL is sufficient to leave the polling loop. It can still be the previous document's URL; the return value's `errorText`/loader information is ignored. Failed `readState` falls back to the **requested** URL.
- `chrome.ts`, `newTab`: `/json/new?url=...` starts a navigation, then `navigateLive` issues another `Page.navigate` for that URL. Observe one initial navigation instead of accidentally dispatching it twice.
- `chrome.ts`, `openFreshTab`: returns the requested URL without proving document arrival/readiness, and closes the previous target before establishing why it stopped answering.
- `chrome.ts`, `navigate`: the catch-all fallback treats different failures as a dead tab. A context change, load failure, or modal can therefore enter tab replacement.
- `chrome.ts`, `reload`: catches an ambiguous `Page.reload` error by evaluating `location.reload()` and later substitutes an empty page state when reading fails. That can issue a reload twice or hide a pending confirmation.
- `chrome.ts`, `evalCmd`: a failed fresh JS probe is used for renderer-recovery advice; a modal can block that probe too.
- `apps/control/src/nav/cdp.ts`, `PROBE`: directly reads `document.documentElement.scrollHeight`; early documents can have no root. Built-in snapshots must be null-safe and carry readiness rather than look like a completed empty page.
- `apps/control/src/nav/devtools.ts`, `attach`: the persistent recorder enables Runtime, Log and Network, but does not track Page dialog state. CLI calls close their sockets, so command-local observations alone cannot explain a dialog to the next invocation.

## Implementation sequence

### 1. Establish protocol/runtime behavior and receipt types

Start with a disposable headful Chromium fixture on the installed image. Verify the Page lifecycle and dialog events against that actual browser version; current upstream protocol definitions are a reference, not runtime proof.

Introduce a shared typed observation/receipt helper (suggested `nav/page-state.ts`). Preserve successful top-level `{url, title, heading, text}` fields and add bounded navigation metadata:

- `outcome`: `ready | loading | blocked_dialog | failed | unknown`.
- `dispatch`: `not_sent | acknowledged | unknown`. A command timeout after dispatch is not proof that it did nothing.
- Target/browser epoch, main-frame and loader identity when available; observation time and elapsed time.
- Sanitized `requestedUrl` separately from the observed `url`. If current URL cannot be verified, use an explicit unavailable value/empty URL, never the requested destination as evidence of arrival.
- Document ready state and readable-root/body availability when observed.
- Stable error code and next action (`wait`, `inspect`, `resolve_dialog`, or none).

For navigate/reload, exit 0 only on verified `ready`; non-ready states return a typed receipt and nonzero exit with safe inspect/wait guidance. A read-only query may successfully observe `loading` without pretending its empty element list is a ready document. Document this distinction and test compatibility with existing JSON consumers.

Readiness means the relevant document is committed/readable. It does not promise app hydration, network idleness, or completed map/image rendering.

### 2. Correlate navigation with the correct document

- Subscribe before dispatch, enable lifecycle notifications, and correlate main-frame/loader/context changes with the requested operation.
- Inspect `Page.navigate` return fields: `frameId`, optional `loaderId`, `errorText`, and optional download outcome. Support redirects and same-document navigation, for which the loader ID can be omitted.
- Use one absolute deadline; each protocol call and observation wait fits its remaining budget. Avoid stacking several full per-call timeouts after the operation deadline.
- Wait for the appropriate readable document and current default main-frame execution context. Do not accept an old non-about URL as completion.
- Built-in inspection probes may retry bounded context-teardown errors after resolving that same target's current context. Never infer that caller-authored JavaScript is read-only by parsing its text; do not replay arbitrary eval, click, submit or reload.
- Keep binding validation and target identity throughout. A tab switch, recycled display, or changed browser epoch must not redirect an in-flight retry into another owner.

### 3. Observe native dialogs across CLI invocations

- Extend the existing persistent recorder with Page dialog opening/closed observations and a small atomic target/epoch-bound state receipt. Provide immediate command-local observation too, so reload does not wait for a recorder poll to explain its own dialog.
- Retain dialog type, observation time, target/frame identity, and `hasBrowserHandler`. Do **not** persist or echo dialog `message`, `defaultPrompt`, or closed-event `userInput`; they can contain arbitrary secrets.
- Preserve open state until an observed close or proven target/epoch replacement. Age alone must not turn an open dialog into “no dialog”. After reconnect or missing event coverage, report uncertainty rather than claiming absence.
- Check dialog evidence before renderer health diagnosis, zombie sweeping, tab replacement, or reload recovery. An unverified probe timeout is not crash proof.
- Never auto-accept/dismiss a dialog or clear a beforeunload guard. Keep the existing unsaved draft and tab available to the operator.

**Protocol compatibility gate:** `javascriptDialogOpening.hasBrowserHandler=false` means Page-domain engagement can stall execution until protocol handling. Confirm that observing the target browser preserves its native dialog behavior. If it does not, stop and resolve that blocker explicitly; do not silently introduce auto-acceptance or claim a VNC-visible dialog exists.

### 4. Fix null-safe reads and recovery classification

- Make PROBE and viewport metrics handle missing root/body without throwing; carry a loading observation through the page read boundary.
- Remove ambiguous reload re-dispatch. A protocol method's definitive unsupported response is different from losing its acknowledgement.
- Use explicit recovery categories. Network/TLS/load errors, dialogs, context churn and unknown timeouts must not enter dead-tab closure.
- Create a fresh target only when the original target is proven gone/crashed or the caller explicitly requests a new tab. Preserve a live target whenever its state is unknown.
- Give new-tab creation one navigation owner: create a blank target then issue one navigation, or create with URL and only observe it. Do not combine both paths.
- Reuse the same arrival/readiness checks for normal and fresh-tab navigation; keep the current target/draft until its disposition is justified.

## Files and commit boundaries

One PR with three reviewable commits:

1. Shared page-state types, bounded deadlines, lifecycle/context correlation and regression tests (`nav/cdp.ts`, new `nav/page-state.ts`, associated tests).
2. Navigation/new-tab/reload/eval integration, null-safe page reads and dialog recorder receipts (`nav/chrome.ts`, `nav/page.ts`, `nav/devtools.ts`, existing tests).
3. Reproducible browser fixtures, CLI documentation/guidance and rollout notes. Update seed guidance only for the changed receipt/recovery contract, not unrelated autonomy policies.

Use `nav/privacy.ts` at every output/retention boundary. Any wrapper change belongs in `images/opencode/ob-chrome.sh` or `ob-page.sh`; avoid spreading state logic into shell wrappers.

## Acceptance matrix

| Fixture / fault | Pass condition |
| --- | --- |
| Delayed/streamed SSR with an old document still visible | Receipt belongs to the committed destination or explicitly says loading; one navigation dispatch. |
| No body/root during early load | `ob-page read` returns typed loading data; no null-scrollHeight/page exception. |
| Redirect and same-document/hash navigation | Correct observed URL/context; no fabricated loader requirement or duplicate navigation. Sensitive URL fields stay redacted. |
| Target created but still about:blank; failed HTTPS/TLS/DNS load | No requested-URL success. Receipt distinguishes loading/failure/unknown and names the actual target. |
| Immediate context teardown after navigation | Known read probes reconnect to the same target's new main-frame context; arbitrary eval executes at most once. |
| Dirty textarea + real user activation + beforeunload | One reload dispatch; pending-dialog receipt; tab and exact draft survive until explicit operator resolution. |
| Eval while confirmation is open | Bounded dialog diagnosis, no “reload the unresponsive renderer” advice and no tab replacement. |
| Dialog closes; recorder reconnects; tab/epoch changes | Correct state transition; stale records cannot apply to a different target. Missing coverage stays explicit. |
| Genuine target crash vs lost command acknowledgement | Distinct outcomes. Only positive crash/gone evidence permits automatic target recovery; an uncertain mutation is not replayed. |
| Secret-bearing synthetic dialog text and auth URLs | No dialog message/prompt/user input is persisted or printed; no query/fragment/userinfo leakage in receipts. |

The native-dialog test must open a real browser confirmation after a trusted fixture interaction; dispatching a synthetic beforeunload DOM event is not equivalent proof. Count requested-route hits/protocol actions to detect double navigation/reload. Use synthetic data and a disposable browser/profile only.

## Verification and rollout

- Run focused CDP/chrome/page/devtools/privacy tests, actual CLI browser fixtures, and `bun run --cwd apps/control typecheck`.
- Run the full suite with `bun test --isolate --parallel=2`; the prior monolithic run exposed cross-file global/mock contamination. Run workspace typechecks before final PR submission.
- Measure `bun run bench:browser` before/after when a safe throwaway screen is available. If shared capacity is occupied, use an isolated fixture environment or report the benchmark limitation; do not evict active/held screens or bypass the configured cap.
- No server DB migration or dashboard redesign is expected. CDP/CLI/recorder code is desktop payload: build images and update existing desktops. Restart passive recorders to load the added dialog observation; preserve active agent turns and user-held screens.
- Verify installed hashes, delayed-document and real-dialog receipts, and a normal navigation smoke test before closing the five issues. No claim that every immediate eval can survive a later unrelated application navigation.

## PR body / closure checklist

Describe the observed-vs-requested URL contract, readiness threshold, one-dispatch guarantee, native-dialog behavior, sanitized retention, failure/unknown semantics, and rollout steps. Attach fixture receipts and command counts, not private pages or credentials. Link all five issues; add closing references only after their acceptance cases pass (especially #174's post-navigation context reproduction).

Keep separate follow-up PRs for action-change detection/empty-field clearing (#175/#210/#176), numbered-tab targeting (#215), native pointer/clipboard/key delivery, ambiguous OTP classification (#237/#246), and generation-aware queued council returns (#238/#239). Durable thread-start receipts (#185/#213) and upstream memory consistency retain their existing tracking.

## Planning evidence

This is a plan, not an implementation or a new PR. It is based on fresh open-issue reads, the current clean `main` source, and the current upstream Chrome DevTools Page protocol JSON. No runtime fixtures were executed in this planning pass and no issue states were changed.

Protocol reference: [Page domain](https://chromedevtools.github.io/devtools-protocol/#/Page), [browser protocol JSON](https://github.com/ChromeDevTools/devtools-protocol/blob/master/json/browser_protocol.json). Verify supported fields on the actual target browser before implementing experimental loader/download options.
