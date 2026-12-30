# Chrome login cancellation and recovery

This plan covers [built-in Chrome logins](desktop-platform-login.md#agent-command). Automatic recovery of changed forms and issue reporting are implemented. The agent cancellation command and automatic cancellation notice remain proposed.

## Implemented recovery for changed pages

The agent delegates [form and location recovery](desktop-platform-login.md#when-a-sign-in-page-changes) with the original request. This lets the guide act while the thread is waiting. It builds temporary steps from verified native controls in the tracked tab and uses the existing owner editor, attempt counter and account review. A missing entry may lead to one check of the approved public home page and one observed sign-in link. A new credential destination still requires a release review.

The controller files a fixed product report for a confirmed change without holding the login open for the issue tracker. A closed or cancelled guide cannot trigger new recovery work. A report already filed can finish independently. The [Chrome fixtures](../apps/control/src/nav/login-recovery.chromium.test.ts) exercise changed fields, redirects, links, missing pages and unsafe forms. The [report tests](../apps/control/src/improvements.test.ts) use simulated external destinations.

## Proposed cancellation behavior

When the owner chooses **Cancel**, the requesting agent should learn that the owner cancelled and stop waiting. If the agent needs to abandon its own pending request, it should be able to cancel it without asking the owner to click anything. **Close**, Escape and minimizing should still let the owner resume. Cancelling cannot undo a submission or sign the account out of shared Chrome.

## What failed

On revision `3de4bc16`, two probes used the real `ob-ask` CLI, control HTTP routes and in-memory SQLite with the simulated desktop from [the thread tests](../apps/control/src/thread-questions.test.ts). No live account was used.

To reproduce, file a website request for each [catalog origin](../apps/control/src/nav/desktop-login-sites.ts) with a fresh operation ID. Save the question ID and end the requesting turn. In one run cancel before opening Chrome. In the other, open the guide and simulate `unsupported` with reason `changed`, the error in the Facebook report. Use the dashboard's `cancel` action for that question, then compare the dashboard's `status` with the agent's `ob-ask website --session SESSION --mode status --operation OPERATION_ID`.

| Observation | Result in both runs |
| --- | --- |
| Send a normal prompt while the login is pending | All 38 returned HTTP 409 with `question_pending` |
| Choose **Cancel** and read owner status | All 38 returned `cancelled` and recorded a rejected question. Neither the prompt gate nor the screen remained locked |
| Read `login status OPERATION_ID` or repeat the original operation with the same ID in the fixture | All 38 still returned `waiting: true` for the same question |
| Drain pending answers after cancellation | All 38 delivered zero prompts to the agent |

There are two independent faults.

1. [Desktop cleanup](../apps/control/src/desktop-login.ts) calls `answerQuestion(id, owner, null)` and emits `questions.changed`. This refreshes the dashboard. The [delivery drain](../apps/control/src/thread-questions.ts) only processes answered or sending questions. Reusing the [success continuation](../apps/control/src/agent-questions.ts) would falsely tell the agent that the owner confirmed the account.
2. [Website operations](../apps/control/src/website-discovery.ts) cache the initial receipt for 16 minutes. Neither a status lookup nor an identical replay checks the current question. A separate Facebook success fixture resumed the task once and still returned the old waiting receipt. The [Chrome CLI](../images/opencode/ob-chrome.sh) has no `login cancel` command. The internal thread-deletion helper can stop multiple flows and has the wrong scope for an agent.

A failed cleanup can also leave a real wait. When the first simulated tab close failed, Cancel returned `unavailable`, the question stayed pending and the screen stayed locked. The five-second retry released both holds. The agent still saw the initial receipt. [Ordinary prompts](../apps/control/src/server.ts) and [queued messages](../apps/control/src/thread-queue.ts) cannot start a new turn while the question is pending. A command alone would leave an idle agent stuck.

## Fix in the shared controller

1. **Record one outcome per request.** At publication, persist a bounded login record alongside the [question](../packages/db/src/schema.ts). Bind the account, root thread, calling turn and assistant step, question ID and operation ID. Keep the operation signature for conflict checks. Store only lifecycle metadata, including the stop reason and notice delivery state. Never store page content, account details, credentials, viewer data or grant tokens there.
2. **Serialize cancellation and confirmation.** In `desktop-login.ts`, atomically reserve the winning transition against the exact pending request before asynchronous work. A committed confirmation wins over late Cancel. A cancellation reservation blocks late open, guide and finish results from approving or reviving the login. Reuse `stop` for viewer shutdown, tab cleanup and Google profile quarantine. Keep the screen hold across failures and restart. Show **Cancelling…** while cleanup retries. Only finalize cancellation, release the wait and publish the outcome once cleanup is safe. Coordinate expiry and the orphan sweep with this same transition.
3. **Return live status.** Resolve the original operation, matching retries and any linked receipts against that record. Preserve conflict checks and the existing lost-reply command across restart. Retain outcomes for a bounded period covering the request and recovery window. Never replay a login to recover a reply.
4. **Tell the original agent.** Commit a durable notice with owner cancellation. For example, “The owner cancelled sign-in. No account was confirmed. Stop waiting and do not retry.” Use a fixed status message with a unique request marker. Keep the question rejected. Never pass it through the success prompt. Under the session send lock, verify the account, original root, request and unchanged conversation, then reserve and deliver once after the requesting turn finishes. Reconcile uncertain sends against the transcript by marker. If a queued or new turn wins, provide the result as context before its first action. Avoid duplicate sends, blocking the queue or waking a sleeping desktop. Retain status for the next eligible turn. Suppress stale delivery after replacement, deletion or revoked access.

| Proposed agent result | `waiting` | Agent action |
| --- | --- | --- |
| `pending` | true | Point to the card and end the turn. No polling |
| `cleanup_pending` | false | Stop. Control owns cleanup and keeps the screen protected |
| `cancelled` with actor `owner` or `agent` | false | Stop waiting. Do not retry or assume the account is signed out |
| `expired` or `interrupted` | false | Report the observed outcome without attributing it to the owner |
| `completed` | false | Leave task resumption to the existing confirmation path |
| Unknown or retired operation | false | Report unavailable status. Never infer success or file another request |

## Let the agent cancel its own request

- Keep `ob-chrome --session SESSION login status OPERATION_ID` for lost replies. It must recover the original `question` handle. Carry the pending handle in the originating agent's trusted task context so it can recover without guessing IDs.
- Add `ob-chrome --session SESSION login cancel QUESTION_ID` through [ob-ask](../scripts/ob-ask.sh) and a strict control handler before the new-question gate. Require a trusted runtime binding to the calling foreground root and task. The shared desktop bearer and supplied IDs alone cannot prove the caller. Have the host validate the tool invocation and supply short-lived, request-bound authorization outside model-visible arguments. Refuse unbound callers. Recheck ownership, request identity and state at the transition. Never offer cancellation by site or by thread alone.
- Return the outcome directly. Repeated cancellation of the same request is harmless. A lost response is recovered by status. A late request cannot affect a replacement. Reject foreign, child, worker, council and scheduled callers. Keep owner-only Google profile management, private vault sessions, one-time reports and unrelated questions outside this operation.
- **After the agent ends its turn**, its original request delegates recovery to control. Reconcile on startup and during the existing pending-question sweep. A missing live flow after recovery with no outstanding hold, or a definitively lost browser that cannot resume, ends as interrupted. A recorded cancellation finishes through the cleanup retry path with its original reason. Deliver the corresponding status without requiring another chat message. An idle agent, a hidden modal, a device challenge or a recoverable “page changed” screen alone never authorizes cancellation. Preserve the 15-minute deadline for healthy waits.

## Acceptance and rollout

- Add the two catalog runs above to the thread integration suite. Assert fresh status before and after owner and agent cancellation, exactly one owner-cancel notice, no success prompt, no credential data, no extra Chrome launch and an unblocked next message. Verify a confirmed login resumes once. Exercise the CLI over HTTP, including lost replies and mismatched or stale IDs.
- Race cancellation against open, submission, confirmation, duplicate calls, expiry, logout and replacement. Simulate failed cleanup, restart, an orphan after the turn ends, a sleeping desktop, queued input, lost notice acknowledgement and thread deletion. Check the screen hold and profile quarantine throughout. Verify denied callers and unchanged private login, report and ordinary approval behavior.
- Test the [card](../apps/web/src/DesktopWebsiteLogin.tsx) and [shared request state](../apps/web/src/WebsiteLogin.tsx) in Chat and the Request Center in English and French on desktop and mobile. Distinguish **Close** from **Cancel**, show cleanup progress, and recover a lost response without repeating input. Keep owner cancellation available on the error screen.
- Update CLI help, [agent instructions](../apps/control/src/nav/desktop-login-cli.ts) and the [desktop skill](../images/opencode/seed/skills/desktop/SKILL.md#website-login) together. Run the [existing login suites](desktop-platform-login.md#verification-and-rollout) and the new recovery tests. Stage any additive storage migration and trusted runtime support before enabling the command. Ship control, web, CLI and rebuilt desktop together. Older clients must fail safely. Drain outstanding cleanup before rollback and retain durable outcomes.
