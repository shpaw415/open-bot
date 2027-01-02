# CLI harnesses in the Open-bot dashboard

OpenCode handles the conversation and its history. The subscription providers Codex, Claude Code, Muse and Antigravity each run a separate tool loop inside the desktop. The dashboard uses the same work row for all of them. Native OpenCode providers still use their original tool parts.

## Activity

The bridge translates tool starts and results into bounded `[ob-step]` records inside the existing reasoning stream. A local ordinal identifies the step within the assistant message. The tool label and fallback title come from a fixed vocabulary. A structured command or file field can also provide a preview of up to 120 characters. A shell step from any of the four CLIs can show `bash` followed by `cd /home/agent/workspace && ls -la`. A later result keeps the preview. Older events without previews retain their fallback titles. Opaque IDs, output, patch contents, arbitrary provider titles and MCP arguments stay out of the record. Never send executable tool calls back to OpenCode for actions the harness already took.

Claude Code supplies structured tool inputs. Codex reports a command on the execution item. Muse sessions send JSON in `args` or a user shell command in `commandText`. Antigravity can send its input in a later ACP update. In one-shot mode Muse 1.5 only echoes the Bash command in the final result metadata. The same row gains its preview then, without copying stdout.

The bridge unwraps common shell launchers and stops the preview at unsupported syntax, assignments, URLs, known sensitive arguments and credential patterns. Control checks the preview again before using it as a title. Previews are saved with the conversation and can show local paths and ordinary arguments. Keep sensitive data out of command lines and filenames. The filter cannot recognize every private value.

Control's `HarnessSteps` handles fragments on the per-user event pump and sends only validated changes to the dashboard. History, pagination and message sync supply complete snapshots under the same part IDs. The browser reconciles terminal states even when an intervening text part separates start and result. Older `[tool]` history gets generic labels with no inferred success. After control restarts, an unfinished reasoning part can recover its earlier steps only once OpenCode flushes that part. Activity is limited to 1,000 calls per assistant message.

OpenCode can turn reasoning into assistant text on a model change. The desktop’s seeded `tool-guards.ts` plugin filters CLI assistant reasoning from the model view before OpenCode converts messages or compacts history. This also handles legacy `[tool]` events. Saved dashboard steps, native reasoning, tool results and literal examples in chat text stay intact.

## Automation results

Control marks the initial prompt and each answer continuation for an ordinary cron job. The CLI bridge keeps tool activity separate and publishes the final answer once. It uses Codex message phases, Claude Code’s final result, Muse message boundaries and tool events when only text chunks are available. The saved reply and the next turn’s conversation fingerprint must agree. Ordinary chat still streams progress.

The scheduler checks the whole final reply before clipping the preview. Only a standalone, valid `[ob-ask]` object creates a request. Mixed prose and malformed decisions produce an explicit result without echoing the payload. Check the persisted reply with `bun scripts/verify-harness-transfer.ts`. Roll out control and the rebuilt desktop together.

## Switching providers

Switch between turns in the same dashboard conversation. The first turn on a CLI receives the available OpenCode transcript and supported images. A return to a live CLI session sends only the intervening exchanges and the new request. This preserves its own tool context. The bridge requires a matching thread ID, launch settings, and conversation prefix ending in a completed reply. The session must be idle. A changed project, screen hold, persona or catalog can require a fresh session. After eviction, a restart, a fork or history compaction, a new session receives the available history, including any summary supplied by OpenCode.

The handoff labels past tool results and keeps the beginning and end of each result within 4,000 characters. It never turns history into executable tool calls. An agent can inspect the shared workspace for up-to-date results. The other CLI’s private tool output, reasoning, running commands and pending approvals stay with that CLI. Switching does not transfer ownership of a running operation.

## Conversation settings

A session belongs to a provider and thread. Persona identity and instructions, skill and MCP allowlists, the mirrored skill inventory, effective MCP configuration and startup-only provider options participate in reuse. Changes reopen the harness with the conversation history. Codex and Muse also recheck their scoped catalogs before continuing. Codex receives the current model and effort per turn. Muse receives the current effort. Returning to default effort reopens a session so a previous explicit override cannot persist.

The Assistant allows all desktop skills by default. Built-in personas allow the desktop's non-plugin MCP servers and any explicit additions. The runtime OpenViking server is included in the catalog, clone snapshots and deny rules. Explicit blocks win. The MCP settings page shows OpenCode's connection status. Each CLI establishes its own connections. The bridge log's `configuredMcpServers` counts eligible configuration entries only.

| Provider | Scoped skills | Scoped MCP |
| --- | --- | --- |
| Codex | Disable excluded paths through thread-local skill configuration, preserving existing disabled paths. | Send nested stdio and HTTP entries with literal names. Disable inherited MCP servers, apps and plugin contributions. Refuse ambiguous collisions with native entries. |
| Claude Code | Disable native slash-command discovery and give the file reader an index of permitted desktop skills. | Use strict MCP configuration. Keep credentials in an owner-only temporary file. |
| Muse | Apply temporary activation overrides to user, project, bundled and plugin skills. | Use session servers. Refuse a scoped launch when native settings would add servers that cannot be isolated. Forced one-shot runs report unrepresentable names such as dotted server names. |
| Antigravity | Disable default customizations in scoped sessions and use an allowed file index with ACP permission checks for scoped skills. | Send the filtered registry through ACP. The shared headless transport cannot honor scopes. |

A scoped session failure never retries through a less restrictive transport. These settings curate discovery and tool access. All four providers retain the desktop shell, workspace and permission to read files as the desktop user. A persona is not a filesystem sandbox. OpenCode's own subagent implementation and providers' native tools can differ.

## Plugin Creator reviews

For clear build requests, Plugin Creator summarizes the plan and proceeds with private source work. It honors an explicit effort in the current request and otherwise records medium. Plan-only requests stop at the plan. If the user requests approval or a plan card is already in use, it presents each revision with `ob-ask plugin-plan` and waits for an explicit start before scaffolding. Changes, pause, dismissal and expiry never start development. Ship control and dashboard together, then refresh the desktop image for the CLI and seed skills. Older clients cannot start a plan. No database migration is required. Role-specific behavior belongs in the persona and its skills. Keep shared agent instructions for genuinely global rules.

Each Plugin Creator council starts exactly one Security and one UI/UX reviewer, including for command-only plugins. Security checks privacy, permissions, runtime safety and dependencies. UI/UX checks usability and agreed behavior, including setup, command output and errors. If the checkout contains `DIRECTIVE.md`, UI/UX must read it. The isolated CLI bridge includes it in the initial reads for that role.

Use `ob-plugin council start DIR --from SESSION --effort medium` with the recorded level. The minimum score per role is 7/10 for minimal, 8.5/10 for medium and 10/10 for high. A caller that omits effort on a new council gets high. This setting controls refinement rounds, independently of the provider's reasoning settings. Higher effort can use more tokens. No level skips required fixes, source coverage or runtime tests.

Reviewers return a plain text score and checked evidence. Deductions include concrete changes. A required fix blocks approval even if the score reaches the target. Control preserves the target on resume and checks the original prompt. After changes start a new council with the same effort. Use `finish`, `show` and `history` for readable results or add `--json` for automation. Existing open councils retain their original report format. Old receipts have no inferred score.

Control tracks an initial review plus six correction starts per account and canonical checkout, separately from the six prior reports retained for display. Changing files, effort or creator thread does not reset it. After two consecutive completed corrections without fewer required findings or a smaller total shortfall at the same blocker count, stop. Approval still requires every individual role. Reviewers reuse role-specific IDs such as `[lost-draft]`. A new required issue needs evidence and a ` | why: regression: ...` or ` | why: missed: ...` explanation. An unexplained blocker pauses work and remains blocking. Inspect `progress` in `show` or `history` for added, remaining and resolved issues. Defer optional work for passing roles.

On unchanged source, one targeted recovery can replace unapproved reviewers before a pause. Partial dispatch counts once. A dispatch that reaches nobody can be retried. Finish and close before handoff. On a rejected revision with Security approval, run `ob-plugin council test DIR` before editing, including at a correction pause. It checks TypeScript when a project config is present and runs Bun tests in independent offline copies. These diagnostics never grant approval or replace release tests.

**Continuing the same task.** After a correction limit or stall, the user can say “continue” in the original chat to authorize six more correction starts. An explicit “continue until done” also permits further sets of six while reviews show progress. The coordinator interprets the actual message in the user's language. After finishing and closing the council, check `ob-plugin council show DIR --json` for `progress.renewable`. Before editing, use `ob-plugin council continue DIR --from SESSION`, adding `--until-done` only for ongoing work. The same command covers additional repairs after approval on the last correction. If that revision is ready to deliver, proceed directly with the normal handoff.

Continuation preserves findings, history, coordinator and effort. After edits start a fresh council. Only user direction resets consecutive stalls. In ongoing mode the sixth completed assessment must improve on the start of that set, using the same comparison as above. Each renewal updates the comparison point. Two consecutive stalls still pause the work. History shows `progress.continuation`, `renewed`, `remaining` and `stop`. On a lost response, check history before proceeding. The user may direct another continuation after a later correction pause. Approval ends automatic renewal. Incomplete or truncated evidence cannot earn an extension. Watchdog stops, failed recovery and unexplained blockers require separate resolution. Installation and publication still need their own consent.

For a genuinely new task only, use `--new-request` on start. Both operations require a fresh dashboard submission after the last review. The agent must explicitly request the appropriate operation. Automatic wakes, status questions and unrelated messages never direct a continuation. Control checks delivery, timing and session, storing only the latest successful submission time and consumption state per thread for up to 64 threads per account. A submission may be used once. Older reviews finish with their original roster, prompts and receipts. If the coordinator requests an eligible recovery on an older review, both new reviewers start fresh. The old sessions remain available for idle checks and cleanup. Their reports cannot approve the replacement council. Ship control with the DB package and rebuild the desktop image for the CLI and guides. No migration.

Deploy marketplace Pages and the review worker together for the [publication checks](plugin-dependencies.md). Ship control and a rebuilt desktop image together for the new persona, CLI and skills. No database migration is needed.

Start a council from a creator chat using Codex, Claude Code or a native OpenCode model. Control checks the creator thread, desktop selection and Team chat in that order. A locked Team member uses only Team chat. Muse and Antigravity remain ineligible. The daily guard keeps its native reviewer and text-only fallback. The marketplace runs its own review on publish.

Control sends each CLI reviewer to a dedicated model ID hidden from the chat picker. It checks the desktop catalog before creating sessions. A missing route requires an updated desktop or a different model. There is no retry through ordinary CLI chat. After a sign-in or version failure, wait for idle and resolve the problem before retrying.

A visible report can arrive before OpenCode records the final stop and completion time. Run `ob-plugin council finish DIR` before closing, including when a reviewer requests changes. Control rechecks incomplete transcripts twice while the reviewer is quiet. A “Review completion unverified” notice means at least one reviewer still lacks a clean ending. Check `ob-thread council status NAME` and run `finish` again. If the status is unavailable, restore the desktop connection first.

For an older stalled council with its sessions still open, run `ob-plugin council finish DIR` on the unchanged checkout before resuming. OpenCode 1.19.6 can request automatic compaction after a large review has already stopped. The isolated bridge refuses that separate request. Control recognizes the linked compaction request and failed summary, verifies the original stop, completion time, model, prompt and reads, and records the original report ID. The summary still counts toward the step cap. A missing stop, an extra prompt or a different summary cannot establish a verdict. A closed council can reuse only previously saved receipts.

If `finish` reports `review_compaction_interrupted`, an older bridge stopped after reads and the reviewer never returned a verdict. Update control and rebuild the desktop image before resuming the unchanged revision. A failed summary or a read result cannot count as a report.

### Large plugin reviews

OpenCode reads the checklist, manifest, applicable directive and review view index under the council’s read-only permissions. When a plugin’s file inventory exceeds 12,000 characters, control emits a valid whole-path JSON prefix in the brief and materializes the complete sorted inventory under the read-only review view (`INDEX.txt` and `inventory/page-1.txt..page-N.txt`) in bounded chunks, alongside decoded inline skills when present. The daily guard keeps its skill-only view separate. The bridge keeps the original brief and that first batch on every page. It groups later results by serialized UTF-8 size, targeting up to 320 KiB depending on the selected model’s context and output allowance. A single read can exceed this target. The hard limit is 1 MiB per CLI request. The full OpenCode transcript can be larger.

Each page runs in a fresh isolated process on the selected subscription, gated by a FIFO review concurrency cap (`OPEN_BOT_REVIEW_CONCURRENCY`, default `2`, clamped to `1..4`) and per-step / outer review timeouts (`OPEN_BOT_REVIEW_STEP_TIMEOUT_MS`, default 10 minutes; `OPEN_BOT_REVIEW_TIMEOUT_MS`, default 25 minutes). When another page is needed, the same reviewer records checks, confirmed blockers, recommendations and outstanding questions. The bridge carries those notes and the exact read requests forward. It stores checkpoints with the next read batch in the same OpenCode turn. Each result stays whole. The reviewer still needs to follow truncated reads with `offset` and `limit` and cover the full required source. Only OpenCode can execute reads, up to twelve per batch. If a reviewer requests more than twelve valid in-scope files or clean relative paths in one step, the bridge asks once for a corrected read batch; out-of-scope, traversal, forbidden-segment, or malformed requests fail closed immediately.

If an intermediate JSON object uses the final report format or otherwise fails checkpoint validation, the bridge can ask the reviewer to check that same page once more. The correction uses the same reads and prior notes in a fresh isolated process. It stays in the original OpenCode turn and does not consume the council resume. The bridge preserves blocker strings from both replies and checks the combined notes against the 16 KiB limit before advancing. Unreadable JSON, malformed blocker lists, invalid saved checkpoints, broken read pairs and transport failures never trigger this correction.

A checkpoint cannot approve a plugin. With any confirmed blocker, the reviewer must explicitly request a required fix. The bridge appends missing original blockers to the final report before OpenCode records the final stop. A report that drops all required fixes fails. Control checks the recorded model, original prompt, completed reads and final report against the same revision. The bridge logs a numeric estimate of the OpenCode transcript under `reviewUsageEstimate`, and sanitized `reviewErrorKind` / `reviewErrorStage` fields on failure. It omits the optional usage frame on isolated reviews because OpenCode would use that estimate to trigger automatic compaction. Ordinary chat usage is unchanged.

Run `ob-plugin council finish DIR` and inspect `ob-plugin council show DIR`. If a reviewer stops before a verdict, use the diagnostic to decide what to fix.

- `review_history_limit` means one request still exceeded 1 MiB. On older desktop images this limit applied to the entire history. Update control and the desktop image before retrying.
- `review_replay_failed` means the CLI failed on a large input or exceeded its context window. Check the provider’s context window and sign-in.
- `review_checkpoint_failed` means a page could not be verified, its blockers could not be preserved, or the reviewer failed to request changes despite a confirmed blocker.
- `review_auth_required` means the CLI sign-in expired or failed. Re-authenticate the provider in Config -> Providers before resuming.
- `review_cli_outdated` means the installed CLI does not support isolated plugin reviews. Update and rebuild the desktop image before resuming.
- `review_isolation_failed` means the CLI could not confirm tool-free read-only isolation (or attempted tool activity). Update the desktop image or check CLI settings before resuming.
- `review_rate_limited` means the provider hit a rate or usage limit. Wait for the limit to reset before resuming.
- `review_timeout` means a review step or the overall review request timed out. Resume with narrower reads using `offset` and `limit`.
- `review_invalid_read_request` means the reviewer requested an invalid, oversized, or out-of-scope file read.
- `review_cli_unavailable`, `review_cli_turn_failed`, and `review_bridge_failed` indicate CLI process startup/exit, turn execution, or desktop bridge failures.

Once all reviewers are idle, use `ob-plugin council resume DIR` once on unchanged source. This preserves approvals and reruns unapproved roles. Never post a second prompt or retry a watchdog stop. If the failure persists, run `finish` and report the affected roles. Normal close is available when every current role has a verdict or one of these recorded failures. A failed review stays unapproved after close. Neither a checkpoint nor a failure grants offline tests, installation or publication.

An interrupted turn can also be recorded as `invalid_report / turn_not_done`, including on councils started before recovery limits were added. Once every active role has a recorded verdict or terminal failure and all sessions are idle, use `ob-thread council close NAME` even if the checkout has since changed. The failure reasons remain in `ob-plugin council history DIR` after the next start. A changed revision requires independent review. Existing recovery limits and pauses still apply.

Codex requires app-server 0.179.0 or later with explicit `sandbox: "read-only"`, `approvalPolicy: "never"`, isolated dynamic tools, empty environments, and read-only network-disabled sandbox confirmation; the bridge refreshes `account/read` once if needed and emits only the final `final_answer` message. Claude Code requires safe mode, restricted mode, strict MCP configuration and an empty tool list. Never enable ordinary chat transports as a fallback.

## Verification and deployment

Run the suites in separate processes because some desktop and UI tests install process-wide mocks.

```sh
bun test images/opencode/tool-guards.test.ts
bun scripts/verify-harness-transfer.ts
bun scripts/verify-plugin-cli-reviews.ts
bun test apps/control/src/session-state.test.ts
bun test apps/control/src/delegations.test.ts
bun test apps/control/src/councils.test.ts
bun test apps/control/src/council-receipt-contract.test.ts
bun test apps/control/src/plugin-council.test.ts
bun test apps/control/src/plugin-guard.test.ts
TEST_CODEX_OFFLINE=1 bun test apps/control/src/cli-bridge
bun test apps/control/src/{harness-steps,events,messages-sync,messages-trim,personas,thread-post,prompt-send,threads}.test.ts
bun test apps/control/src/mcp.test.ts
bun test apps/web/src/{harness-steps.render.test.tsx,chat-view.test.ts,timeline.test.ts,thread-timeline.render.test.tsx,message-db-engine.test.ts,conversation-store.test.ts,personalities-scope.render.test.tsx}
bun test apps/web/src/providers-cli.render.test.tsx
bun run --cwd apps/control typecheck
bun run --cwd apps/web typecheck
bun run --cwd apps/web build
```

The transfer check uses the local `open-bot-opencode:local` Docker image with external networking disabled. It runs the real OpenCode server with the checkout’s bridge and plugin, local provider fixtures, all 20 ordered provider switches, a bridge restart and compaction.

The plugin review check runs the installed Codex and Claude Code executables against local model fixtures in a Docker container with external networking disabled. Set `TEST_DESKTOP_IMAGE` to test a specific local desktop build. It checks both roles for persisted stop markers, completion times and receipt message IDs. It verifies isolation, source reads and closed approval and retries one invalid UI/UX report. Each role reads roughly 470,000 declared UTF-16 units plus tests and docs, then a final file. The check verifies more than 1 MiB of reads in one OpenCode turn, bounded CLI requests, a corrected UI/UX page whose blockers survive pagination and closure alongside a new final finding, and a persistently malformed checkpoint that requires a new Security reviewer. A signed-in check also needs an account on each subscription.

The optional Codex check uses a temporary home and local test servers. It needs the Codex binary. For a signed-in smoke test, start a conversation with a restricted persona, run two tools, reload while one is running and check that each call has one step. Change the persona instructions and effort, then disable all skills and servers. Verify the next turn uses the new settings. Repeat on each provider.

Deploy the dashboard, control and desktop bridge together with `bun run update` from the configured instance checkout. Existing desktops need the new image when they next recycle. No database migration is needed.
